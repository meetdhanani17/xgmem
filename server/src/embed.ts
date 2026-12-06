import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-node";

// bge-small-en-v1.5, quantized ONNX, CLS pooling, 384 dims. Runs in-process: no external
// embedding provider, so memory text never leaves the server.
//
// Inference runs in a pool of worker threads: onnxruntime-node's session.run blocks the thread it
// runs on (~20-30 ms per call), which on the main thread stalls every other request and serializes
// all embeddings. Each worker has its own session. This file is both the pool and the worker.
const MODEL_REPO = "Qdrant/bge-small-en-v1.5-onnx-Q";
const MODEL_DIR = process.env.XGMEM_MODEL_DIR ?? path.join(os.homedir(), ".xgmem", "models");
const DIR = path.join(MODEL_DIR, MODEL_REPO.replace("/", "_"));
const MAX_TOKENS = 512;
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const CPUS = os.availableParallelism();
// ponytail: half the logical CPUs (each worker gets 2 ORT threads), capped at 8 to bound memory (~160 MB each);
// set XGMEM_EMBED_WORKERS when a container CPU quota is below what the host reports.
const WORKERS = Number(process.env.XGMEM_EMBED_WORKERS) || Math.max(1, Math.min(8, Math.floor(CPUS / 2)));

type Kind = "query" | "passage";

async function download(file: string) {
  const dest = path.join(DIR, file);
  if (fs.existsSync(dest)) return;
  const url = `${process.env.HF_ENDPOINT ?? "https://huggingface.co"}/${MODEL_REPO}/resolve/main/${file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: ${res.status} ${res.statusText}`);
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${dest}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${dest}.part`, dest); // a cut-off download is never mistaken for a complete one
}

// ---------- worker side ----------

async function serve(threads: number) {
  const json = (f: string) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"));
  const tokenizer = new Tokenizer(json("tokenizer.json"), json("tokenizer_config.json"));
  const session = await ort.InferenceSession.create(path.join(DIR, "model_optimized.onnx"), {
    graphOptimizationLevel: "all",
    intraOpNumThreads: threads,
  });
  // ponytail: text past 512 tokens is truncated for the vector (lexical search still sees all of it);
  // chunk long memories if recall on their tails turns out to matter.
  const run = async (text: string, kind: Kind) => {
    let ids: number[] = tokenizer.encode(kind === "query" ? QUERY_PREFIX + text : text).ids;
    if (ids.length > MAX_TOKENS) ids = [...ids.slice(0, MAX_TOKENS - 1), ids[ids.length - 1]]; // keep [SEP]
    const dims = [1, ids.length];
    const out = await session.run({
      input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), dims),
      attention_mask: new ort.Tensor("int64", new BigInt64Array(ids.length).fill(1n), dims),
      token_type_ids: new ort.Tensor("int64", new BigInt64Array(ids.length), dims),
    });
    const h = out.last_hidden_state;
    const cls = (h.data as Float32Array).subarray(0, h.dims[2]);
    const norm = Math.hypot(...cls) || 1;
    return `[${Array.from(cls, (x) => x / norm).join(",")}]`;
  };
  parentPort!.on("message", async ({ id, text, kind }: { id: number; text: string; kind: Kind }) => {
    try {
      parentPort!.postMessage({ id, vec: await run(text, kind) });
    } catch (e) {
      parentPort!.postMessage({ id, error: e instanceof Error ? e.message : String(e) });
    }
  });
  parentPort!.postMessage({ ready: true });
}

if (!isMainThread && workerData?.xgmemEmbed) void serve(workerData.threads);

// ---------- pool side ----------

type Job = { resolve: (v: string) => void; reject: (e: Error) => void };
type Slot = { worker: Worker; jobs: Map<number, Job> };

let nextId = 0;
let pool: Promise<Slot[]> | undefined;

function spawn(threads: number, slots: Slot[]): Promise<Slot> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { xgmemEmbed: true, threads } });
    const slot: Slot = { worker, jobs: new Map() };
    worker.on("message", (m: { ready?: true; id: number; vec?: string; error?: string }) => {
      if (m.ready) {
        worker.unref(); // from here on, only pending jobs keep the process alive
        return resolve(slot);
      }
      const job = slot.jobs.get(m.id)!;
      slot.jobs.delete(m.id);
      if (!slot.jobs.size) worker.unref();
      if (m.error) job.reject(new Error(m.error));
      else job.resolve(m.vec!);
    });
    worker.on("error", (e: Error) => {
      reject(e);
      for (const j of slot.jobs.values()) j.reject(e);
      slot.jobs.clear();
    });
    worker.on("exit", () => {
      // ponytail: a dead worker is dropped, not replaced; the pool restarts once all are gone.
      const i = slots.indexOf(slot);
      if (i >= 0) slots.splice(i, 1);
      if (!slots.length) pool = undefined;
    });
  });
}

/** Downloads the model if needed and starts the workers. Safe to call repeatedly. */
export const warmModel = () =>
  (pool ??= (async () => {
    for (const f of ["model_optimized.onnx", "tokenizer.json", "tokenizer_config.json"]) await download(f);
    const threads = Math.max(1, Math.floor(CPUS / WORKERS));
    const slots: Slot[] = [];
    slots.push(...(await Promise.all(Array.from({ length: WORKERS }, () => spawn(threads, slots)))));
    return slots;
  })().catch((e) => {
    pool = undefined; // retry on next call
    throw e;
  }));

/** One L2-normalized vector, as a pgvector literal. Runs on the least busy worker. */
export async function embed(text: string, kind: Kind): Promise<string> {
  const slots = await warmModel();
  const slot = slots.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    slot.jobs.set(id, { resolve, reject });
    slot.worker.ref();
    slot.worker.postMessage({ id, text, kind });
  });
}

// ---------- chunking ----------

const CHUNK_CHARS = 1200; // ~300 tokens of prose; title + chunk stays well inside MAX_TOKENS
const OVERLAP = 200; // so a fact split across a boundary is whole in one of the two chunks

/** Overlapping windows of `text`, cut at a line or word break where one is near the end. */
export function chunk(text: string): string[] {
  if (text.length <= CHUNK_CHARS + OVERLAP) return [text];
  const out: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(text.length, start + CHUNK_CHARS);
    if (end < text.length) {
      const nl = text.lastIndexOf("\n", end);
      const sp = text.lastIndexOf(" ", end);
      const cut = nl > start + CHUNK_CHARS * 0.6 ? nl : sp > start + CHUNK_CHARS * 0.6 ? sp : end;
      end = cut;
    }
    out.push(text.slice(start, end));
    if (end >= text.length) break;
    start = Math.max(end - OVERLAP, start + 1);
  }
  return out;
}

/** One vector per chunk of a memory, each embedded with the title so it keeps its subject.
 * [0] goes in memories.embedding, the rest in memory_chunks. */
export const embedMemory = (title: string, content: string) =>
  Promise.all(chunk(content).map((c) => embed(`${title}\n${c}`, "passage")));
