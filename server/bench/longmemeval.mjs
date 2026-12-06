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
// stratified by question type. XGMEM_MIN_SIMILARITY=-1 disables the relevance floor for comparison.
import fs from "node:fs";
import { createRequire } from "node:module";

const [dataFile, outFile, sampleArg] = process.argv.slice(2);
if (!dataFile || !outFile) throw new Error("usage: node bench/longmemeval.mjs <data.json> <results.jsonl> [sample]");

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { createApp } = require("../dist/app.js");
const { migrate, pool } = require("../dist/db.js");
const { bootstrap } = require("../dist/admin.js");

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
  const abs = q.question_id.endsWith("_abs");
  const row = {
    id: q.question_id,
    type: q.question_type + (abs ? "_abs" : ""),
    returned: ranked.length,
    truncated,
    ...(abs ? {} : { s: score(ranked, q.answer_session_ids) }),
    ranked,
    gold: q.answer_session_ids,
    saveMs: t1 - t0,
    searchMs: t2 - t1,
  };
  fs.appendFileSync(outFile, JSON.stringify(row) + "\n");
  n++;
  const eta = (((Date.now() - started) / n) * (todo.length - n)) / 60000;
  console.log(`${n}/${todo.length} ${q.question_id} ${row.type} returned=${row.returned} any@5=${row.s?.["any@5"] ?? "-"} search ${row.searchMs}ms ~${eta.toFixed(0)} min left`);
}

const rows = fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const scored = rows.filter((r) => r.s);
const avg = (rs, m) => ((100 * rs.reduce((a, r) => a + r.s[m], 0)) / rs.length).toFixed(1);
const table = {};
for (const [g, rs] of Object.entries({ overall: scored, ...Object.groupBy(scored, (r) => r.type) }))
  table[g] = { n: rs.length, "any@5": avg(rs, "any@5"), "all@5": avg(rs, "all@5"), "any@10": avg(rs, "any@10"), "ndcg@10": avg(rs, "ndcg@10"), "returned nothing": rs.filter((r) => !r.returned).length };
console.table(table);
const absRows = rows.filter((r) => !r.s);
if (absRows.length) console.log(`abstention questions: ${absRows.length}, avg results returned ${(absRows.reduce((a, r) => a + r.returned, 0) / absRows.length).toFixed(1)}`);
const ms = rows.map((r) => r.searchMs).sort((a, b) => a - b);
console.log(`search latency median ${ms[ms.length >> 1]} ms, p95 ${ms[Math.floor(ms.length * 0.95)]} ms; sessions truncated to ${MAX} chars: ${rows.reduce((a, r) => a + r.truncated, 0)}`);
await app.close();
await pool.end();
