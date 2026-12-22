// LongMemEval retrieval benchmark (https://github.com/xiaowu0162/LongMemEval), free and local.
// For each question: fresh FLASHMEMORY_HOME, `remember` every haystack session through the real MCP server,
// `recall` the question, and score whether the evidence sessions come back (session level, like the
// official print_retrieval_metrics.py; abstention questions skipped). Also scores keyword-only (FTS5
// BM25 on the same database) as a baseline. No LLM calls, nothing paid.
// usage: node longmemeval.mjs <longmemeval_s_cleaned.json> <results.jsonl> [sample=all]
// Appends one line per question and skips ids already in results.jsonl, so it can be stopped and resumed.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [dataFile, outFile, sampleArg] = process.argv.slice(2);
if (!dataFile || !outFile) throw new Error("usage: node longmemeval.mjs <data.json> <results.jsonl> [sample]");
const K = [5, 10];

const all = JSON.parse(fs.readFileSync(dataFile, "utf8")).filter((q) => !q.question_id.endsWith("_abs"));
// Stratified sample: every n-th question within each type, so all types stay represented.
let questions = all;
if (sampleArg) {
  const ratio = Number(sampleArg) / all.length;
  const byType = Object.groupBy(all, (q) => q.question_type);
  questions = Object.values(byType).flatMap((qs) => {
    const n = Math.max(1, Math.round(qs.length * ratio));
    return Array.from({ length: n }, (_, i) => qs[Math.floor((i * qs.length) / n)]);
  });
}
const done = new Set(
  fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : []
);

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

const started = Date.now();
let n = 0;
for (const q of questions) {
  if (done.has(q.question_id)) continue;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "flashmemory-lme-"));
  const client = new Client({ name: "longmemeval", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { ...process.env, FLASHMEMORY_HOME: home },
      stderr: "ignore",
    })
  );
  const t0 = Date.now();
  for (const [i, sid] of q.haystack_session_ids.entries()) {
    const text = q.haystack_sessions[i].map((t) => `${t.role}: ${t.content}`).join("\n");
    const r = await client.callTool({
      name: "remember",
      arguments: { title: `Session ${sid} (${q.haystack_dates[i]})`, content: `Date: ${q.haystack_dates[i]}\n${text}` },
    });
    if (r.isError) throw new Error(`remember failed for ${sid}: ${r.content[0].text}`);
  }
  const t1 = Date.now();
  const res = await client.callTool({ name: "recall", arguments: { query: q.question, limit: 10 } });
  const t2 = Date.now();
  await client.close();

  // recall lists the best matches in full ("## #id Session <sid> ...") then one-liners ("- #id Session <sid> ..."), in rank order.
  const text = res.content[0].text;
  const ranked = [...text.matchAll(/^(?:## |- )#\d+ Session (\S+) \(/gm)].map((m) => m[1]);

  // Keyword-only baseline on the same database, with FlashMemory's own FTS query.
  const db = new DatabaseSync(fs.existsSync(path.join(home, "xgmem.db")) ? path.join(home, "xgmem.db") : path.join(home, "flashmemory.db"), { readOnly: true });
  const terms = q.question.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const kw = db
    .prepare(
      `SELECT m.title FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid
       WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT 10`
    )
    .all(terms.map((t) => `"${t}"`).join(" OR "))
    .map((r) => r.title.match(/^Session (\S+) \(/)[1]);
  db.close();
  fs.rmSync(home, { recursive: true, force: true });

  const row = {
    id: q.question_id,
    type: q.question_type,
    sessions: q.haystack_session_ids.length,
    flashmemory: score(ranked, q.answer_session_ids),
    keyword: score(kw, q.answer_session_ids),
    rememberMs: t1 - t0,
    recallMs: t2 - t1,
  };
  fs.appendFileSync(outFile, JSON.stringify(row) + "\n");
  n++;
  const left = questions.filter((x) => !done.has(x.question_id)).length - n;
  const eta = (((Date.now() - started) / n) * left) / 60000;
  console.log(`${n}/${n + left} ${q.question_id} ${q.question_type} any@5=${row.flashmemory["any@5"]} recall ${row.recallMs}ms, ~${eta.toFixed(0)} min left`);
}

// Summary over everything in the results file.
const rows = fs.readFileSync(outFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const avg = (rs, sys, m) => (100 * rs.reduce((a, r) => a + r[sys][m], 0)) / rs.length;
const groups = { overall: rows, ...Object.groupBy(rows, (r) => r.type) };
const table = {};
for (const [g, rs] of Object.entries(groups))
  table[g] = {
    n: rs.length,
    "FlashMemory any@5": avg(rs, "flashmemory", "any@5").toFixed(1),
    "FlashMemory all@5": avg(rs, "flashmemory", "all@5").toFixed(1),
    "FlashMemory any@10": avg(rs, "flashmemory", "any@10").toFixed(1),
    "FlashMemory ndcg@10": avg(rs, "flashmemory", "ndcg@10").toFixed(1),
    "keyword any@5": avg(rs, "keyword", "any@5").toFixed(1),
    "keyword ndcg@10": avg(rs, "keyword", "ndcg@10").toFixed(1),
  };
console.table(table);
const ms = rows.map((r) => r.recallMs).sort((a, b) => a - b);
console.log(`recall latency median ${ms[Math.floor(ms.length / 2)]} ms, p95 ${ms[Math.floor(ms.length * 0.95)]} ms`);
