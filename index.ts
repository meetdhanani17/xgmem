#!/usr/bin/env node
// flashmemory: long-term memory shared across coding agents (Claude Code, Cursor, ...).
// Agents store free-text memories; recall is hybrid search (bge-small ONNX vectors + SQLite FTS5 keywords).
// Each project gets a generated flashmemory.md index at its root (xgmem.md in projects set up before the rename) so agents see what exists without a tool call.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-node";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type BetterSqlite3 from "better-sqlite3";

// Before the rename to FlashMemory: XGMEM_* settings, ~/.xgmem, xgmem.db and xgmem.md. Existing ones keep
// being used, so an upgrade keeps every memory and the @xgmem.md lines already in people's rules files.
const LEGACY_HOME = path.join(os.homedir(), ".xgmem");
const HOME =
  process.env.FLASHMEMORY_HOME ??
  process.env.XGMEM_HOME ??
  (fs.existsSync(LEGACY_HOME) ? LEGACY_HOME : path.join(os.homedir(), ".flashmemory"));
const MODEL_DIR =
  process.env.FLASHMEMORY_MODEL_DIR ??
  process.env.XGMEM_MODEL_DIR ??
  (fs.existsSync(path.join(LEGACY_HOME, "models")) ? path.join(LEGACY_HOME, "models") : path.join(os.homedir(), ".flashmemory", "models"));
/** The index file in a folder: xgmem.md where one already exists, else flashmemory.md. */
const indexFile = (dir: string) => (fs.existsSync(path.join(dir, "xgmem.md")) ? path.join(dir, "xgmem.md") : path.join(dir, "flashmemory.md"));
const DB_FILE = fs.existsSync(path.join(HOME, "xgmem.db")) ? path.join(HOME, "xgmem.db") : path.join(HOME, "flashmemory.db");
const GLOBAL = "global";
// bge-small truncates at 512 tokens, so long text is embedded in overlapping chunks: up to
// CHUNK_CHARS each, fewer for token-dense text (see chunk()).
const CHUNK_CHARS = 1200;
const CHUNK_OVERLAP = 200;
const MIN_CHUNK_CHARS = 100;
const RRF_K = 60;

// Node 24+: built-in node:sqlite. Node 18-23: better-sqlite3 v11 (prebuilt binaries for exactly
// those versions; an optional dep, so npm skips it on 24+ where it can't install). Both bundle
// SQLite with FTS5, and the calls used here (exec/prepare/run/get/all/close) behave the same.
// ponytail: drop better-sqlite3-v11 and this switch when Node < 24 support goes.
const nodeMajor = Number(process.versions.node.split(".")[0]);
const Database = (
  nodeMajor >= 24
    ? (await import("node:sqlite")).DatabaseSync
    : (await import("better-sqlite3-v11" as string)).default
) as typeof BetterSqlite3;

fs.mkdirSync(HOME, { recursive: true });
const db = new Database(DB_FILE);
// WAL + busy_timeout: several clients (one server process each) can share the file.
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,          -- 'git:<root commit>', else the project root path, or 'global'
    root TEXT NOT NULL DEFAULT '',  -- where the project was last seen on disk ('' for global)
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '',
    files TEXT NOT NULL DEFAULT '{}', -- JSON {path: sha1 of content when saved}
    updated_at TEXT NOT NULL,
    UNIQUE (project, title)
  );
  CREATE TABLE IF NOT EXISTS chunks (
    memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    vec BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS chunks_memory ON chunks(memory_id);
  CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(title, content, tags);
`);
// Databases from before `root` existed: their project key was the root path.
const cols = db.prepare("PRAGMA table_info(memories)").all() as { name: string }[];
if (!cols.some((c) => c.name === "root")) {
  try {
    db.exec(`ALTER TABLE memories ADD COLUMN root TEXT NOT NULL DEFAULT '';
             UPDATE memories SET root = project WHERE project <> '${GLOBAL}';`);
  } catch {} // another server process migrated it first
}

interface Memory {
  id: number;
  project: string;
  root: string;
  title: string;
  content: string;
  tags: string;
  files: string;
  updated_at: string;
}

// ---------- embeddings ----------

// bge-small-en-v1.5, quantized ONNX. Same files, cache folder, prefixes and CLS pooling that
// fastembed used before, so vectors already stored stay comparable and the model isn't re-downloaded.
const MODEL_REPO = "Qdrant/bge-small-en-v1.5-onnx-Q";
const MAX_TOKENS = 512;

async function download(dir: string, file: string) {
  const dest = path.join(dir, file);
  if (fs.existsSync(dest)) return;
  const url = `${process.env.HF_ENDPOINT ?? "https://huggingface.co"}/${MODEL_REPO}/resolve/main/${file}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: ${res.status} ${res.statusText}`);
  fs.mkdirSync(dir, { recursive: true });
  // ponytail: buffers the file (~65MB) in memory; stream it if a bigger model is ever used.
  fs.writeFileSync(`${dest}.part`, Buffer.from(await res.arrayBuffer()));
  fs.renameSync(`${dest}.part`, dest); // a cut-off download is never mistaken for a complete one
}

async function loadModel() {
  const dir = path.join(MODEL_DIR, MODEL_REPO.replace("/", "_"));
  for (const f of ["model_optimized.onnx", "tokenizer.json", "tokenizer_config.json"]) await download(dir, f);
  const json = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
  return {
    tokenizer: new Tokenizer(json("tokenizer.json"), json("tokenizer_config.json")),
    session: await ort.InferenceSession.create(path.join(dir, "model_optimized.onnx"), {
      graphOptimizationLevel: "all",
    }),
  };
}

let modelPromise: ReturnType<typeof loadModel> | undefined;
const model = () =>
  (modelPromise ??= loadModel().catch((e) => {
    modelPromise = undefined; // retry on next call
    throw e;
  }));

/** Raw CLS vectors. Each batch is padded only to its longest input: fastembed padded everything to
 * 512, which made a short query ~16x slower, and vectors match the old ones at cosine 1.0000. */
async function embed(texts: string[]): Promise<number[][]> {
  const { tokenizer, session } = await model();
  const toks = texts.map((t) => {
    const tok: number[] = tokenizer.encode(t).ids; // the package's exports map hides its types from NodeNext
    // Truncate the way the Rust tokenizer does: keep the trailing [SEP].
    return tok.length > MAX_TOKENS ? [...tok.slice(0, MAX_TOKENS - 1), tok[tok.length - 1]] : tok;
  });
  const n = texts.length;
  const len = Math.max(...toks.map((t) => t.length));
  const ids = new BigInt64Array(n * len); // [PAD] is id 0
  const mask = new BigInt64Array(n * len);
  toks.forEach((tok, i) =>
    tok.forEach((id, j) => {
      ids[i * len + j] = BigInt(id);
      mask[i * len + j] = 1n;
    })
  );
  const dims = [n, len];
  const out = await session.run({
    input_ids: new ort.Tensor("int64", ids, dims),
    attention_mask: new ort.Tensor("int64", mask, dims),
    token_type_ids: new ort.Tensor("int64", new BigInt64Array(n * len), dims),
  });
  const h = out.last_hidden_state;
  const [, seq, hidden] = h.dims;
  const data = h.data as Float32Array;
  return texts.map((_, i) => Array.from(data.subarray(i * seq * hidden, i * seq * hidden + hidden)));
}

const normalize = (v: number[]) => {
  const n = Math.hypot(...v) || 1;
  return Float32Array.from(v, (x) => x / n);
};
const toBlob = (v: Float32Array) =>
  new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
// Copy first: blobs come back as Buffers, which may be views into a shared pool.
const fromBlob = (b: Uint8Array) => new Float32Array(new Uint8Array(b).buffer);

/** Overlapping slices of `text` that each fit the model's window after `prefix`. Prose fits in
 * CHUNK_CHARS; token-dense text (minified code, JSON) is shrunk until it fits, so embed() never
 * truncates a chunk and no text falls between one chunk's cut-off and the next chunk's start. */
async function chunk(prefix: string, text: string): Promise<string[]> {
  const { tokenizer } = await model();
  const tokens = (s: string): number => tokenizer.encode(prefix + s).ids.length; // with [CLS]/[SEP]
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    let len = Math.min(CHUNK_CHARS, text.length - i);
    // ponytail: below MIN_CHUNK_CHARS (only with a huge title) accept truncation rather than loop.
    for (let n; len > MIN_CHUNK_CHARS && (n = tokens(text.slice(i, i + len))) > MAX_TOKENS; )
      len = Math.max(MIN_CHUNK_CHARS, Math.floor(((len * MAX_TOKENS) / n) * 0.95));
    out.push(text.slice(i, i + len));
    if (i + len >= text.length) break;
    i += len - Math.floor((len * CHUNK_OVERLAP) / CHUNK_CHARS); // overlap scales with the chunk
  }
  return out;
}

async function embedPassages(title: string, content: string) {
  const prefix = `passage: ${title}\n`;
  const texts = (await chunk(prefix, content)).map((c) => prefix + c);
  const vecs: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += 16) vecs.push(...(await embed(texts.slice(i, i + 16))).map(normalize));
  return vecs;
}

// ---------- helpers ----------

function str(v: unknown, field: string): string {
  if (typeof v !== "string" || !v.trim())
    throw new Error(`${field} must be a non-empty string`);
  return v.trim();
}

function strList(v: unknown): string[] {
  if (v == null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new Error("tags/files must be arrays of strings");
  return v.map((x: string) => x.trim()).filter(Boolean);
}

interface Project {
  key: string; // stored in memories.project
  root: string; // folder on disk right now
  git: boolean;
}

/** Oldest commit's hash: the same for every clone of a repo, wherever it lives. */
function rootCommit(root: string): string | null {
  // ponytail: a shallow clone's oldest commit isn't the real root, so shallow clones keep path keys.
  if (fs.existsSync(path.join(root, ".git", "shallow"))) return null;
  try {
    const out = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    return out.split(/\s+/).filter(Boolean).sort()[0] ?? null; // several roots: pick one deterministically
  } catch {
    return null; // git missing, or no commits yet
  }
}

const gitIds = new Map<string, string | null>();

/** Project for a path: nearest ancestor with .git (keyed by root commit), else the path itself. */
function resolveProject(p: unknown): Project | null {
  if (p == null || p === "") return null;
  const dir = fs.realpathSync.native(path.resolve(str(p, "projectPath")));
  let root = dir;
  let git = false;
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, ".git"))) {
      [root, git] = [d, true];
      break;
    }
    if (path.dirname(d) === d) break;
  }
  if (!gitIds.has(root)) gitIds.set(root, git ? rootCommit(root) : null);
  const id = gitIds.get(root);
  const key = id ? `git:${id}` : root;
  // Adopt rows saved under the old path key, and record where the project lives now (it may have moved).
  if (key !== root) db.prepare("UPDATE OR IGNORE memories SET project = ? WHERE project = ?").run(key, root);
  db.prepare("UPDATE memories SET root = ? WHERE project = ? AND root <> ?").run(root, key, root);
  return { key, root, git };
}

// Global memories have no root, so their file paths resolve as given (use absolute paths).
const rootOf = (m: { project: string; root: string }) => (m.project === GLOBAL ? process.cwd() : m.root);

function hashFile(root: string, file: string): string {
  try {
    return createHash("sha1").update(fs.readFileSync(path.resolve(root, file))).digest("hex");
  } catch {
    return "missing";
  }
}

function trackedFiles(m: Memory): Record<string, string> {
  try {
    return JSON.parse(m.files || "{}");
  } catch {
    return {}; // rows from before content tracking: untracked
  }
}

/** Files a memory covers whose content changed since it was saved, so agents don't trust stale notes. */
function changedFiles(m: Memory): string[] {
  return Object.entries(trackedFiles(m))
    .filter(([f, h]) => hashFile(rootOf(m), f) !== h)
    .map(([f]) => f);
}

function writeDigest(project: string, root: string) {
  const rows = db
    .prepare(
      "SELECT id, title, tags, updated_at FROM memories WHERE project = ? ORDER BY updated_at DESC"
    )
    .all(project) as unknown as Memory[];
  const isGlobal = project === GLOBAL;
  const dir = isGlobal ? HOME : root;
  if (!fs.existsSync(dir)) return; // project moved away since it was last seen; next call there rewrites it
  const file = indexFile(dir);
  const lines = [
    "# FlashMemory memory index",
    "",
    "<!-- Generated by flashmemory. Do not edit by hand: use the remember / forget tools. -->",
    "",
    isGlobal
      ? "Global memories shared by every project."
      : `Memories for this project. Before reading code to answer a question, call the FlashMemory \`recall\` tool with a short query and projectPath \`${root}\` to get the full text. Save non-obvious findings with \`remember\`. After changing code, call \`stale\` and update the memories it lists.`,
    "",
    ...(rows.length
      ? rows.map(
          (r) =>
            `- #${r.id} ${r.title}${r.tags ? ` [${r.tags}]` : ""} (${r.updated_at.slice(0, 10)})`
        )
      : ["_No memories yet._"]),
  ];
  fs.writeFileSync(file, lines.join("\n") + "\n");
}

function tx<T>(fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec("COMMIT");
    return r;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

// ---------- tools ----------

async function remember(a: Record<string, unknown>) {
  const title = str(a.title, "title").replace(/\s+/g, " ").slice(0, 200);
  const content = str(a.content, "content");
  const pr = resolveProject(a.projectPath);
  const project = pr?.key ?? GLOBAL;
  const root = pr?.root ?? "";
  const tags = strList(a.tags).join(", ");
  const files = JSON.stringify(
    Object.fromEntries(strList(a.files).map((f) => [f, hashFile(rootOf({ project, root }), f)]))
  );
  const vecs = await embedPassages(title, content); // outside the transaction: slow

  const { id, updated } = tx(() => {
    const existing = db
      .prepare("SELECT id FROM memories WHERE project = ? AND title = ?")
      .get(project, title) as { id: number } | undefined;
    const now = new Date().toISOString();
    let id: number;
    if (existing) {
      id = existing.id;
      db.prepare(
        "UPDATE memories SET content = ?, tags = ?, files = ?, updated_at = ? WHERE id = ?"
      ).run(content, tags, files, now, id);
      db.prepare("DELETE FROM chunks WHERE memory_id = ?").run(id);
      db.prepare("DELETE FROM memories_fts WHERE rowid = ?").run(id);
    } else {
      id = Number(
        db
          .prepare(
            "INSERT INTO memories (project, root, title, content, tags, files, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
          )
          .run(project, root, title, content, tags, files, now).lastInsertRowid
      );
    }
    db.prepare(
      "INSERT INTO memories_fts (rowid, title, content, tags) VALUES (?, ?, ?, ?)"
    ).run(id, title, content, tags);
    const ins = db.prepare("INSERT INTO chunks (memory_id, vec) VALUES (?, ?)");
    for (const v of vecs) ins.run(id, toBlob(v));
    return { id, updated: !!existing };
  });

  writeDigest(project, root);
  return `${updated ? "Updated" : "Saved"} memory #${id} "${title}" (${project === GLOBAL ? "global" : root}).`;
}

// Results within this similarity of the best match come back in full; the rest as one-liners.
// ponytail: tuned on a handful of queries (best ~0.8, unrelated ~0.6-0.7); revisit with more data.
const FULL_MARGIN = 0.05;

function fullText(m: Memory, similarity?: number) {
  const changed = changedFiles(m);
  const files = Object.keys(trackedFiles(m));
  const meta = [
    m.project === GLOBAL ? "global" : path.basename(m.root),
    `updated ${m.updated_at.slice(0, 10)}`,
    similarity != null && `similarity ${similarity.toFixed(2)}`,
  ].filter(Boolean);
  const header = [
    `## #${m.id} ${m.title}`,
    `_${meta.join(" · ")}_`,
    m.tags && `tags: ${m.tags}`,
    files.length > 0 && `files: ${files.join(", ")}`,
    changed.length > 0 &&
      `⚠ STALE: ${changed.join(", ")} changed since this was saved. Re-read them, then update this memory with remember (same title).`,
  ].filter(Boolean);
  return `${header.join("\n")}\n\n${m.content}`;
}

async function recall(a: Record<string, unknown>) {
  const get = db.prepare("SELECT * FROM memories WHERE id = ?");
  if (a.ids != null) {
    const ids = Array.isArray(a.ids) ? a.ids.map(Number) : [];
    if (!ids.length || ids.some((i) => !Number.isInteger(i)))
      throw new Error("ids must be a non-empty array of memory ids");
    return ids
      .map((id) => {
        const m = get.get(id) as unknown as Memory | undefined;
        return m ? fullText(m) : `#${id}: no such memory.`;
      })
      .join("\n\n");
  }

  const query = str(a.query, "query");
  const limit = Math.min(Math.max(Number(a.limit ?? 5) || 5, 1), 20);
  const pr = resolveProject(a.projectPath);
  // Outside any git repo (e.g. a parent folder of several repos): also search projects below it.
  const below = pr && !pr.git ? path.join(pr.root, path.sep) : null;
  const scope = !pr
    ? ""
    : below
      ? "AND (m.project IN (?, 'global') OR substr(m.root, 1, ?) = ?)"
      : "AND m.project IN (?, 'global')";
  const params: (string | number)[] = !pr ? [] : below ? [pr.key, below.length, below] : [pr.key];

  // Vector ranking: best-matching chunk per memory.
  // ponytail: brute-force dot product over all chunks; fine to ~100k chunks, add sqlite-vec if recall gets slow.
  const q = normalize((await embed([`query: ${query}`]))[0]);
  const best = new Map<number, number>();
  const chunkRows = db
    .prepare(
      `SELECT c.memory_id AS id, c.vec FROM chunks c JOIN memories m ON m.id = c.memory_id WHERE 1 ${scope}`
    )
    .all(...params) as unknown as { id: number; vec: Uint8Array }[];
  for (const r of chunkRows) {
    const v = fromBlob(r.vec);
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i] * q[i];
    if (s > (best.get(r.id) ?? -Infinity)) best.set(r.id, s);
  }
  const vecRank = [...best].sort((x, y) => y[1] - x[1]).map(([id]) => id);

  // Keyword ranking (BM25). Terms are quoted so user text can't break FTS5 syntax.
  const terms = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const kwRank = terms.length
    ? (
        db
          .prepare(
            `SELECT memories_fts.rowid AS id FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
             WHERE memories_fts MATCH ? ${scope} ORDER BY bm25(memories_fts) LIMIT 100`
          )
          .all(terms.map((t) => `"${t}"`).join(" OR "), ...params) as unknown as { id: number }[]
      ).map((r) => r.id)
    : [];

  // Reciprocal rank fusion of both lists.
  const score = new Map<number, number>();
  const fuse = (ids: number[]) =>
    ids.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + i + 1)));
  fuse(vecRank.slice(0, 100));
  fuse(kwRank);
  const top = [...score].sort((x, y) => y[1] - x[1]).slice(0, limit).map(([id]) => id);
  if (!top.length) return "No memories found.";

  // Best match (and any close to it) in full; weaker matches as one-liners the agent can fetch by id.
  const sim = (id: number) => best.get(id) ?? 0;
  const isFull = (id: number, i: number) => i === 0 || sim(id) > sim(top[0]) - FULL_MARGIN;
  const rows = top.map((id) => get.get(id) as unknown as Memory);
  const out = rows.filter((m, i) => isFull(m.id, i)).map((m) => fullText(m, sim(m.id)));
  const brief = rows.filter((m, i) => !isFull(m.id, i));
  if (brief.length) {
    const lines = brief.map((m) => {
      const text = m.content.replace(/\s+/g, " ");
      const snippet = text.length > 100 ? text.slice(0, 100) + "…" : text;
      const stale = changedFiles(m).length > 0 ? " · ⚠ STALE" : "";
      return `- #${m.id} ${m.title} · similarity ${sim(m.id).toFixed(2)}${stale} · ${snippet}`;
    });
    out.push(
      `Weaker matches (call recall with ids [${brief.map((m) => m.id).join(", ")}] for full text):\n${lines.join("\n")}`
    );
  }
  return out.join("\n\n");
}

function stale(a: Record<string, unknown>) {
  const pr = resolveProject(a.projectPath);
  if (!pr) throw new Error("projectPath is required");
  const rows = db
    .prepare("SELECT * FROM memories WHERE project = ? AND files NOT IN ('', '{}')")
    .all(pr.key) as unknown as Memory[];
  const hits = rows
    .map((m) => ({ m, changed: changedFiles(m) }))
    .filter((x) => x.changed.length > 0);
  if (!hits.length) return "All memories with tracked files are up to date.";
  return [
    "These memories describe files that changed since they were saved. Re-read the files, then call remember with the same title to update each one (or forget it if it no longer applies):",
    ...hits.map(({ m, changed }) => `- #${m.id} ${m.title} (changed: ${changed.join(", ")})`),
  ].join("\n");
}

function forget(a: Record<string, unknown>) {
  const id = Number(a.id);
  if (!Number.isInteger(id)) throw new Error("id must be an integer");
  const m = db.prepare("SELECT project, root, title FROM memories WHERE id = ?").get(id) as
    | { project: string; root: string; title: string }
    | undefined;
  if (!m) throw new Error(`No memory #${id}`);
  tx(() => {
    db.prepare("DELETE FROM memories WHERE id = ?").run(id); // chunks cascade
    db.prepare("DELETE FROM memories_fts WHERE rowid = ?").run(id);
  });
  writeDigest(m.project, m.root);
  return `Deleted memory #${id} "${m.title}".`;
}

// ---------- MCP server ----------

const projectPathProp = {
  type: "string",
  description:
    "Absolute path of the project (any folder inside it; the git root is used). A folder outside any git repo also searches the projects below it. Omit for global memory.",
};

const server = new Server(
  { name: "flashmemory", version: "1.0.0" },
  {
    capabilities: { tools: {} },
    instructions:
      "FlashMemory is long-term memory shared across coding agents and tools. Before exploring code to answer a question about a project, call `recall` with a short query and the project's root path; it is far cheaper than reading files. After learning something non-obvious (architecture, decisions and why, gotchas, where things live, conventions), call `remember` and list the files it describes in `files`. After you change code, call `stale` and update every memory it lists with `remember` (same title replaces), so memory always matches the latest code. Each project's list of memory titles is in flashmemory.md (or xgmem.md) at its root.",
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "remember",
      description:
        "Save a memory as free text (can be long). Saving again with the same title in the same project replaces it. Store what code can't tell you quickly: architecture, decisions and why, gotchas, where things live.",
      inputSchema: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short one-line title, shown in the flashmemory.md index" },
          content: { type: "string", description: "The full memory text" },
          projectPath: projectPathProp,
          tags: { type: "array", items: { type: "string" } },
          files: {
            type: "array",
            items: { type: "string" },
            description:
              "Files this memory describes (relative to the project root). Their content is fingerprinted so `stale` and `recall` can flag the memory when they change.",
          },
        },
        required: ["title", "content"],
      },
    },
    {
      name: "recall",
      description:
        "Search memories by meaning and keywords. The best matches come back in full, weaker ones as one-line summaries; pass their `ids` to read them in full. With projectPath, searches that project plus global memories; without it, searches everything.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          projectPath: projectPathProp,
          limit: { type: "number", description: "Max results (default 5, max 20)" },
          ids: {
            type: "array",
            items: { type: "number" },
            description: "Instead of searching, return these memories in full (ids from a previous recall or the flashmemory.md index)",
          },
        },
      },
    },
    {
      name: "stale",
      description:
        "List this project's memories whose files changed since they were saved. Call after editing code, then refresh each listed memory with remember (same title).",
      inputSchema: {
        type: "object",
        properties: { projectPath: { ...projectPathProp, description: "Absolute path of the project" } },
        required: ["projectPath"],
      },
    },
    {
      name: "forget",
      description: "Delete a memory by id (ids are shown in the flashmemory.md index and recall results).",
      inputSchema: {
        type: "object",
        properties: { id: { type: "number" } },
        required: ["id"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const a = (req.params.arguments ?? {}) as Record<string, unknown>;
  try {
    let text: string;
    switch (req.params.name) {
      case "remember":
        text = await remember(a);
        break;
      case "recall":
        text = await recall(a);
        break;
      case "stale":
        text = stale(a);
        break;
      case "forget":
        text = forget(a);
        break;
      default:
        throw new Error(`Unknown tool: ${req.params.name}`);
    }
    return { content: [{ type: "text", text }] };
  } catch (e) {
    return {
      content: [{ type: "text", text: `Error: ${e instanceof Error ? e.message : e}` }],
      isError: true,
    };
  }
});

// `FlashMemory --check` (run by the setup prompt): download the model now, so the first `remember`
// doesn't wait on it inside an MCP request, then report and exit.
if (process.argv.includes("--check")) {
  console.log("Loading the embedding model (the first run downloads ~65MB)...");
  try {
    await embed(["query: check"]);
    console.log(`FlashMemory ok: Node ${process.version}, model in ${MODEL_DIR}, database ${DB_FILE}`);
  } catch (e) {
    console.error("flashmemory: failed to load embedding model:", e);
    process.exitCode = 1;
  }
  // No process.exit(): exiting while onnxruntime's threads are alive aborts on macOS.
} else {
  await server.connect(new StdioServerTransport());
  // Warm the model in the background (first run downloads ~65MB into MODEL_DIR).
  model().catch((e) => console.error("flashmemory: failed to load embedding model:", e));
}
