import "./env"; // old XGMEM_* setting names still work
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
// ~/.xgmem/models is where the model was cached before the rename to FlashMemory: reused when present.
const LEGACY_MODEL_DIR = path.join(os.homedir(), ".xgmem", "models");
const MODEL_DIR = process.env.FLASHMEMORY_MODEL_DIR ?? (fs.existsSync(LEGACY_MODEL_DIR) ? LEGACY_MODEL_DIR : path.join(os.homedir(), ".flashmemory", "models"));
const DIR = path.join(MODEL_DIR, MODEL_REPO.replace("/", "_"));
const MAX_TOKENS = 512;
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const CPUS = os.availableParallelism();
// ponytail: half the logical CPUs (each worker gets 2 ORT threads), capped at 8 to bound memory (~160 MB each);
// set FLASHMEMORY_EMBED_WORKERS when a container CPU quota is below what the host reports.
const WORKERS = Number(process.env.FLASHMEMORY_EMBED_WORKERS) || Math.max(1, Math.min(8, Math.floor(CPUS / 2)));

type Kind = "query" | "passage";

// Reranker (cross-encoder): reads the question and a passage together and scores how well the passage
// answers it, 0..1. Off unless FLASHMEMORY_RERANK is set; FLASHMEMORY_RERANK_MODEL picks the model (a Hugging Face
// repo with onnx/model_quantized.onnx and tokenizer.json). Runs in the same workers, loaded on first use.
export const rerankEnabled = () => !["", "0", "off", "false"].includes((process.env.FLASHMEMORY_RERANK ?? "").toLowerCase());
const RERANK_REPO = () => process.env.FLASHMEMORY_RERANK_MODEL || "Xenova/ms-marco-MiniLM-L-6-v2";
const RERANK_FILES = ["onnx/model_quantized.onnx", "tokenizer.json", "tokenizer_config.json"];
const dirOf = (repo: string) => path.join(MODEL_DIR, repo.replace("/", "_"));

async function download(file: string, repo = MODEL_REPO) {
  const dir = dirOf(repo);
  const dest = path.join(dir, file);
  if (fs.existsSync(dest)) return;
  const url = `${process.env.HF_ENDPOINT ?? "https://huggingface.co"}/${repo}/resolve/main/${file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: ${res.status} ${res.statusText}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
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
  // ---- reranker, loaded on first use
  let reranker: Promise<{ tok: Tokenizer; session: ort.InferenceSession; pad: number }> | undefined;
  const loadReranker = (repo: string) =>
    (reranker ??= (async () => {
      const dir = dirOf(repo);
      const read = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      const config = read("tokenizer_config.json");
      const tok = new Tokenizer(read("tokenizer.json"), config);
      const padName = typeof config.pad_token === "string" ? config.pad_token : config.pad_token?.content;
      const pad = (padName && tok.token_to_id(padName)) ?? 0;
      const session = await ort.InferenceSession.create(path.join(dir, RERANK_FILES[0]), { graphOptimizationLevel: "all", intraOpNumThreads: threads });
      return { tok, session, pad };
    })());
  /** One forward pass over all (query, passage) pairs, padded to the longest. */
  const rerank = async (repo: string, query: string, passages: string[]) => {
    const { tok, session, pad } = await loadReranker(repo);
    const q = query.slice(0, 500);
    const encs = passages.map((p) => {
      let text = p.slice(0, 2000);
      for (;;) {
        const e = tok.encode(q, { text_pair: text, return_token_type_ids: true });
        if (e.ids.length <= MAX_TOKENS || text.length < 50) return e;
        text = text.slice(0, Math.floor((text.length * (MAX_TOKENS - 8)) / e.ids.length)); // too long: cut the passage, keep the question
      }
    });
    const len = Math.min(MAX_TOKENS, Math.max(...encs.map((e) => e.ids.length)));
    const n = encs.length;
    const ids = new BigInt64Array(n * len).fill(BigInt(pad));
    const mask = new BigInt64Array(n * len);
    const types = new BigInt64Array(n * len);
    encs.forEach((e, i) => {
      for (let j = 0; j < Math.min(len, e.ids.length); j++) {
        ids[i * len + j] = BigInt(e.ids[j]);
        mask[i * len + j] = 1n;
        types[i * len + j] = BigInt(e.token_type_ids?.[j] ?? 0);
      }
    });
    const dims = [n, len];
    const feeds: Record<string, ort.Tensor> = { input_ids: new ort.Tensor("int64", ids, dims), attention_mask: new ort.Tensor("int64", mask, dims) };
    if (session.inputNames.includes("token_type_ids")) feeds.token_type_ids = new ort.Tensor("int64", types, dims);
    const out = await session.run(feeds);
    const logits = out[session.outputNames[0]];
    const per = logits.data.length / n; // one logit per pair (relevance)
    return Array.from({ length: n }, (_, i) => 1 / (1 + Math.exp(-Number((logits.data as Float32Array)[i * per]))));
  };

  parentPort!.on("message", async (m: { id: number; text: string; kind: Kind } | { id: number; op: "rerank"; repo: string; query: string; passages: string[] }) => {
    const { id } = m;
    try {
      if ("op" in m) return void parentPort!.postMessage({ id, scores: await rerank(m.repo, m.query, m.passages) });
      const { text, kind } = m;
      parentPort!.postMessage({ id, vec: await run(text, kind) });
    } catch (e) {
      parentPort!.postMessage({ id, error: e instanceof Error ? e.message : String(e) });
    }
  });
  parentPort!.postMessage({ ready: true });
}

if (!isMainThread && workerData?.flashmemoryEmbed) void serve(workerData.threads);

// ---------- pool side ----------

type Job = { resolve: (v: any) => void; reject: (e: Error) => void };
type Slot = { worker: Worker; jobs: Map<number, Job> };

let nextId = 0;
let pool: Promise<Slot[]> | undefined;

function spawn(threads: number, slots: Slot[]): Promise<Slot> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { flashmemoryEmbed: true, threads } });
    const slot: Slot = { worker, jobs: new Map() };
    worker.on("message", (m: { ready?: true; id: number; vec?: string; scores?: number[]; error?: string }) => {
      if (m.ready) {
        worker.unref(); // from here on, only pending jobs keep the process alive
        return resolve(slot);
      }
      const job = slot.jobs.get(m.id)!;
      slot.jobs.delete(m.id);
      if (!slot.jobs.size) worker.unref();
      if (m.error) job.reject(new Error(m.error));
      else job.resolve(m.vec ?? m.scores);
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
    if (rerankEnabled()) for (const f of RERANK_FILES) await download(f, RERANK_REPO());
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

/** How well each passage answers the query, 0..1 (cross-encoder), in one batch on the least busy worker. */
export async function rerank(query: string, passages: string[]): Promise<number[]> {
  if (!passages.length) return [];
  const slots = await warmModel();
  const slot = slots.reduce((a, b) => (b.jobs.size < a.jobs.size ? b : a));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    slot.jobs.set(id, { resolve, reject });
    slot.worker.ref();
    slot.worker.postMessage({ id, op: "rerank", repo: RERANK_REPO(), query, passages });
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
