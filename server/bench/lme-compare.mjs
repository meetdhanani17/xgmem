// Side-by-side summary of bench/lme-search.mjs result files (one per search variant).
//   node bench/lme-compare.mjs baseline.jsonl rerank.jsonl ...
// Columns are the files, named by file name. Percentages are over scored (non-abstention) questions.
import fs from "node:fs";
import path from "node:path";

const files = process.argv.slice(2);
if (!files.length) throw new Error("usage: node bench/lme-compare.mjs <results.jsonl> ...");
const runs = files.map((f) => ({ name: path.basename(f, ".jsonl"), rows: fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) }));
// Only the questions every file has (a sample run against a full run compares like with like).
const common = runs.map((r) => new Set(r.rows.map((x) => x.id))).reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
for (const r of runs) r.rows = r.rows.filter((x) => common.has(x.id));

const pct = (rows, m) => (rows.length ? ((100 * rows.reduce((a, r) => a + r.s[m], 0)) / rows.length).toFixed(1) : "-");
const quantile = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
};
const pad = (s, n) => String(s).padStart(n);
const W = Math.max(10, ...runs.map((r) => r.name.length + 1));
const line = (label, cells) => console.log(label.padEnd(34) + cells.map((c) => pad(c, W)).join(""));

line("", runs.map((r) => r.name));
const scored = runs.map((r) => r.rows.filter((x) => !x.abs));
for (const m of ["any@5", "all@5", "any@10", "all@10", "ndcg@10", "any@30", "all@30"]) line(`${m} (${scored[0].length} q)`, scored.map((rows) => pct(rows, m)));

const types = [...new Set(scored[0].map((r) => r.type))].sort();
for (const m of ["all@5", "ndcg@10"]) {
  console.log(`\n${m} by type`);
  for (const t of types) line(`  ${t} (${scored[0].filter((r) => r.type === t).length})`, scored.map((rows) => pct(rows.filter((r) => r.type === t), m)));
}

console.log("\nno answer in the history");
const abs = runs.map((r) => r.rows.filter((x) => x.abs));
line(`  results returned, average (${abs[0].length} q)`, abs.map((rows) => (rows.reduce((a, r) => a + r.returned, 0) / Math.max(1, rows.length)).toFixed(1)));
line("  questions with no results", abs.map((rows) => rows.filter((r) => r.returned === 0).length));
console.log("\nsearch latency (ms)");
line("  median", runs.map((r) => quantile(r.rows.map((x) => x.searchMs), 0.5)));
line("  95th percentile", runs.map((r) => quantile(r.rows.map((x) => x.searchMs), 0.95)));
