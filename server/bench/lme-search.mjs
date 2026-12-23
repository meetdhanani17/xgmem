// LongMemEval search-only benchmark: re-runs the memory search over data that bench/longmemeval.mjs
// already loaded (its projects "lme-<question id>-<run>" stay in the database), so a search variant
// (reranker, cut-off, variety...) is measured in minutes instead of reloading 24k memories for hours.
//
//   DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test \
//     node bench/lme-search.mjs <longmemeval_s_cleaned.json> <results.jsonl> [label]
//
// Server settings (e.g. FLASHMEMORY_RERANK) come from the environment, as for the server. Per question it
// runs one search for 30 results (the default search returns the first 10 of them), so it reports:
//   any@k / all@k / ndcg@k   evidence sessions in the top k (k = 5, 10), as the official metrics
//   any@30 / all@30          the ceiling a reranker can reach: evidence among the top 30 candidates
//   abstention               how many results come back when the answer is not in the history
//   latency                  per search, in this process (embedding + SQL + rerank)
// Prints a summary; bench/lme-compare.mjs puts several result files side by side (over the questions
// they all have, so a sample run compares with the same questions of a full run).
import fs from "node:fs";
import { createRequire } from "node:module";

const [dataFile, outFile, label = "variant"] = process.argv.slice(2);
if (!dataFile || !outFile) throw new Error("usage: node bench/lme-search.mjs <data.json> <results.jsonl> [label]");

const require = createRequire(import.meta.url);
const { pool } = require("../dist/db.js");
const { recall } = require("../dist/recall.js"); // what the API and MCP return; without a graph, memory search alone
const { warmModel } = require("../dist/embed.js");

// LME_SAMPLE=<n>: a sample stratified by question type (as longmemeval.mjs), for slow variants.
const all = JSON.parse(fs.readFileSync(dataFile, "utf8"));
let questions = all;
if (process.env.LME_SAMPLE) {
  const ratio = Number(process.env.LME_SAMPLE) / all.length;
  const byType = Object.groupBy(all, (q) => q.question_type + (q.question_id.endsWith("_abs") ? "_abs" : ""));
  questions = Object.values(byType).flatMap((qs) => {
    const n = Math.max(1, Math.round(qs.length * ratio));
    return Array.from({ length: n }, (_, i) => qs[Math.floor((i * qs.length) / n)]);
  });
}

// The loaded project of each question: the one holding all its haystack sessions (a run that was
// interrupted mid-question left a partial duplicate), with the org and the user who created it.
const { rows: projects } = await pool.query(
  `SELECT p.name, p.id AS project_id, p.organization_id, s.id AS space_id,
          (SELECT pm.user_id FROM project_members pm WHERE pm.project_id = p.id ORDER BY pm.role = 'admin' DESC LIMIT 1) AS user_id
     FROM projects p JOIN memory_spaces s ON s.project_id = p.id
    WHERE p.name LIKE 'lme-%'`
);
const counts = new Map(
  (await pool.query("SELECT space_id, count(*)::int AS n FROM memories WHERE status = 'active' AND space_id = ANY($1::uuid[]) GROUP BY space_id", [projects.map((p) => p.space_id)])).rows.map(
    (r) => [r.space_id, r.n]
  )
);
const byQuestion = new Map();
for (const p of projects) {
  const id = p.name.replace(/^lme-/, "").replace(/-[a-z0-9]+$/, "");
  (byQuestion.get(id) ?? byQuestion.set(id, []).get(id)).push({ ...p, n: counts.get(p.space_id) ?? 0 });
}

const K = [5, 10, 30];
const score = (ranked, gold) => {
  const out = {};
  for (const k of K) {
    const top = ranked.slice(0, k);
    const hits = top.map((s) => gold.includes(s));
    out[`any@${k}`] = hits.some(Boolean) ? 1 : 0;
    out[`all@${k}`] = gold.every((g) => top.includes(g)) ? 1 : 0;
    if (k !== 30) {
      const dcg = hits.reduce((a, h, i) => a + (h ? 1 / Math.log2(i + 2) : 0), 0);
      const idcg = gold.slice(0, k).reduce((a, _, i) => a + 1 / Math.log2(i + 2), 0);
      out[`ndcg@${k}`] = dcg / idcg;
    }
  }
  return out;
};
const sessionOf = (title) => title.match(/^Session (\S+) \(/)?.[1];

await warmModel();
const out = fs.createWriteStream(outFile);
let missing = 0;
const started = Date.now();
for (const [i, q] of questions.entries()) {
  const cands = byQuestion.get(q.question_id) ?? [];
  const p = cands.find((c) => c.n === q.haystack_session_ids.length) ?? cands.sort((a, b) => b.n - a.n)[0];
  if (!p) {
    missing++;
    continue;
  }
  const ctx = { userId: p.user_id, orgId: p.organization_id, role: "owner" };
  const args = { query: q.question, project: p.project_id, scope: "project" };
  // One search for 30: its first 10 are what the default search (limit 10) returns, since the limit
  // only cuts the ranked list (checked: identical on all 470 scored questions).
  const t0 = performance.now();
  const { hits: wide } = await recall(ctx, { ...args, limit: 30 });
  const searchMs = performance.now() - t0;
  const hits = wide.slice(0, 10);
  const abs = q.question_id.endsWith("_abs");
  const ranked = hits.map((h) => sessionOf(h.title));
  const row = {
    id: q.question_id,
    type: q.question_type,
    abs,
    returned: hits.length,
    ranked,
    ranked30: wide.map((h) => sessionOf(h.title)),
    top: hits.slice(0, 3).map((h) => ({ relevance: h.relevance, confidence: h.confidence, matched: h.matched })),
    searchMs: Math.round(searchMs),
    ...(abs ? {} : { s: score(wide.map((h) => sessionOf(h.title)), q.answer_session_ids) }),
  };
  out.write(JSON.stringify(row) + "\n");
  if ((i + 1) % 100 === 0) console.log(`${i + 1}/${questions.length} (${Math.round((Date.now() - started) / 1000)} s)`);
}
await new Promise((r) => out.end(r));
console.log(`${label}: done in ${Math.round((Date.now() - started) / 1000)} s${missing ? `, ${missing} questions not loaded` : ""}`);
await pool.end();
process.exit(0);
