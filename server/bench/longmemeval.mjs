// LongMemEval (https://github.com/xiaowu0162/LongMemEval) retrieval benchmark against the real server
// search (pgvector + tsvector, relevance floor), free and local. For each question: a fresh project,
// every haystack session saved as one memory ("Session <sid> (<date>)"), then a search with the
// question. Scores whether the evidence sessions come back, at session level like the official
// print_retrieval_metrics.py. Abstention (_abs) questions are scored separately: for those the
// "evidence" is a related session that does NOT hold the answer, so only how much comes back is noted.
//
//   DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test \
//     node bench/longmemeval.mjs <longmemeval_s_cleaned.json> <results.jsonl> [sample]
// Appends one line per question and skips ids already in results.jsonl (resumable). The sample is
// stratified by question type. FLASHMEMORY_MIN_SIMILARITY=-1 disables the relevance floor for comparison.
// With the knowledge graph on (FLASHMEMORY_FALKORDB_URL and the engine installed), each question's sessions
// also go through the graph worker and /v1/knowledge/search is scored the same way ("graph": sessions
// of its passages and claim sources, in rank order). LME_DROP_GRAPHS=1 drops each question's graph
// once it is scored, so FalkorDB memory stays flat over a full run (scores are unaffected).
import fs from "node:fs";
import { createRequire } from "node:module";

const [dataFile, outFile, sampleArg] = process.argv.slice(2);
if (!dataFile || !outFile) throw new Error("usage: node bench/longmemeval.mjs <data.json> <results.jsonl> [sample]");

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { createApp } = require("../dist/app.js");
const { migrate, pool } = require("../dist/db.js");
const { bootstrap } = require("../dist/admin.js");
const { graphEnabled } = require("../dist/knowledge/graph.js");
const { runKnowledgeOnce } = require("../dist/knowledge/worker.js");
const { dropGraph } = require("../dist/knowledge/graph.js");
const DROP_GRAPHS = process.env.LME_DROP_GRAPHS === "1";
const GRAPH = graphEnabled();
console.log(`knowledge graph: ${GRAPH ? "on" : "off"}`);

const all = JSON.parse(fs.readFileSync(dataFile, "utf8"));
let questions = all;
if (sampleArg) {
  const ratio = Number(sampleArg) / all.length;
  const byType = Object.groupBy(all, (q) => q.question_type + (q.question_id.endsWith("_abs") ? "_abs" : ""));
  questions = Object.values(byType).flatMap((qs) => {
    const n = Math.max(1, Math.round(qs.length * ratio));
    return Array.from({ length: n }, (_, i) => qs[Math.floor((i * qs.length) / n)]);
  });
}
const done = new Set(fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : []);

await migrate();
const app = await createApp();
await app.listen(0, "127.0.0.1");
const base = await app.getUrl();
const run = Date.now().toString(36);
const token = (await bootstrap(`LongMemEval ${run}`, `lme-${run}@bench.test`)).token;
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await r.text();
  if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
};

const MAX = 20000; // the server's content limit
const K = [5, 10];
const score = (ranked, gold) => {
  const out = {};
  for (const k of K) {
    const top = ranked.slice(0, k);
    const hits = top.map((s) => gold.includes(s));
    const dcg = hits.reduce((a, h, i) => a + (h ? 1 / Math.log2(i + 2) : 0), 0);
    const idcg = gold.slice(0, k).reduce((a, _, i) => a + 1 / Math.log2(i + 2), 0);
    out[`any@${k}`] = hits.some(Boolean) ? 1 : 0;
    out[`all@${k}`] = gold.every((g) => top.includes(g)) ? 1 : 0;
    out[`ndcg@${k}`] = dcg / idcg;
  }
  return out;
};

// Small concurrency so the embedding worker pool is used.
async function pmap(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const j = i++; out[j] = await fn(items[j], j); } }));
  return out;
}

const started = Date.now();
let n = 0;
const todo = questions.filter((q) => !done.has(q.question_id));
for (const q of todo) {
  const project = `lme-${q.question_id}-${run}`;
  await api("POST", "/v1/admin/projects", { name: project });
  const t0 = Date.now();
  let truncated = 0;
  await pmap(q.haystack_session_ids, 4, async (sid, i) => {
    let text = `Date: ${q.haystack_dates[i]}\n` + q.haystack_sessions[i].map((t) => `${t.role}: ${t.content}`).join("\n");
    if (text.length > MAX) { text = text.slice(0, MAX); truncated++; }
    await api("POST", "/v1/memories", { project, title: `Session ${sid} (${q.haystack_dates[i]})`, content: text, kind: "note" });
  });
  const t1 = Date.now();
  const hits = await api("GET", `/v1/memories/search?q=${encodeURIComponent(q.question)}&project=${encodeURIComponent(project)}&scope=project&limit=10`);
  const t2 = Date.now();
  const ranked = hits.map((h) => h.title.match(/^Session (\S+) \(/)[1]);
  let graph = null;
  if (GRAPH) {
    const g0 = Date.now();
    while (await runKnowledgeOnce()) {}
    const g1 = Date.now();
    const kg = await api("GET", `/v1/knowledge/search?q=${encodeURIComponent(q.question)}&project=${encodeURIComponent(project)}&scope=project&limit=30`);
    const g2 = Date.now();
    const titles = [...kg.claims.flatMap((c) => c.sources.map((x) => x.title)), ...kg.passages.map((p) => p.title)];
    const sessions = [...new Set(titles.map((t) => t.match(/^Session (\S+) \(/)?.[1]).filter(Boolean))];
    graph = { ranked: sessions, claims: kg.claims.length, mode: kg.mode, ingestMs: g1 - g0, searchMs: g2 - g1 };
    if (DROP_GRAPHS) {
      const parts = await pool.query("SELECT graph_name FROM kg_partitions WHERE space_id = ANY($1::uuid[])", [Object.keys(kg.revisions)]);
      for (const p of parts.rows) await dropGraph(p.graph_name);
    }
  }
  const abs = q.question_id.endsWith("_abs");
  const row = {
    id: q.question_id,
    type: q.question_type + (abs ? "_abs" : ""),
    returned: ranked.length,
    truncated,
    ...(abs ? {} : { s: score(ranked, q.answer_session_ids) }),
    ...(graph ? { graph: { ...graph, ...(abs ? {} : { s: score(graph.ranked, q.answer_session_ids) }) } } : {}),
    ranked,
    gold: q.answer_session_ids,
    saveMs: t1 - t0,
    searchMs: t2 - t1,
  };
  fs.appendFileSync(outFile, JSON.stringify(row) + "\n");
  n++;
  const eta = (((Date.now() - started) / n) * (todo.length - n)) / 60000;
  const gl = graph ? ` | graph any@5=${row.graph.s?.["any@5"] ?? "-"} ingest ${graph.ingestMs}ms search ${graph.searchMs}ms` : "";
  console.log(`${n}/${todo.length} ${q.question_id} ${row.type} returned=${row.returned} any@5=${row.s?.["any@5"] ?? "-"} search ${row.searchMs}ms${gl} ~${eta.toFixed(0)} min left`);
}

const rows = fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const scored = rows.filter((r) => r.s);
const avg = (rs, m) => ((100 * rs.reduce((a, r) => a + r.s[m], 0)) / rs.length).toFixed(1);
const table = {};
for (const [g, rs] of Object.entries({ overall: scored, ...Object.groupBy(scored, (r) => r.type) }))
  table[g] = { n: rs.length, "any@5": avg(rs, "any@5"), "all@5": avg(rs, "all@5"), "any@10": avg(rs, "any@10"), "ndcg@10": avg(rs, "ndcg@10"), "returned nothing": rs.filter((r) => !r.returned).length };
console.table(table);
const graphRows = scored.filter((r) => r.graph?.s);
if (graphRows.length) {
  const gavg = (rs, m) => ((100 * rs.reduce((a, r) => a + r.graph.s[m], 0)) / rs.length).toFixed(1);
  const gt = {};
  for (const [g, rs] of Object.entries({ overall: graphRows, ...Object.groupBy(graphRows, (r) => r.type) }))
    gt[g] = { n: rs.length, "any@5": gavg(rs, "any@5"), "all@5": gavg(rs, "all@5"), "any@10": gavg(rs, "any@10"), "ndcg@10": gavg(rs, "ndcg@10") };
  console.log("knowledge graph search:");
  console.table(gt);
  const gms = graphRows.map((r) => r.graph.searchMs).sort((a, b) => a - b);
  console.log(`graph search latency median ${gms[gms.length >> 1]} ms, p95 ${gms[Math.floor(gms.length * 0.95)]} ms`);
}
const absRows = rows.filter((r) => !r.s);
if (absRows.length) console.log(`abstention questions: ${absRows.length}, avg results returned ${(absRows.reduce((a, r) => a + r.returned, 0) / absRows.length).toFixed(1)}`);
const ms = rows.map((r) => r.searchMs).sort((a, b) => a - b);
console.log(`search latency median ${ms[ms.length >> 1]} ms, p95 ${ms[Math.floor(ms.length * 0.95)]} ms; sessions truncated to ${MAX} chars: ${rows.reduce((a, r) => a + r.truncated, 0)}`);
await app.close();
await pool.end();
