// Local load test: where does the server spend its time? No paid calls (capture/LLM not exercised).
//   npm run build
//   DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test PORT=3999 node dist/main.js   (another terminal)
//   DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test FLASHMEMORY_URL=http://localhost:3999 node bench/load.cjs
// DATABASE_URL is used to create a throwaway org + token (use the test DB) and to time the embedder in-process.
const os = require("node:os");
const { performance } = require("node:perf_hooks");

const URL_ = (process.env.FLASHMEMORY_URL ?? "http://localhost:3999").replace(/\/$/, "");
const SCALE = Number(process.env.BENCH_SCALE ?? 1); // 0.2 for a quick run

// Deterministic, code-flavoured text so embeddings and lexical search see realistic input.
const WORDS = ("api auth token postgres index query cache retry timeout queue worker deploy docker compose migration schema " +
  "rls policy tenant project member role admin owner session cookie invite password hash scrypt jwt nest controller guard " +
  "module provider embed vector hnsw cosine rrf lexical tsvector search recall memory decision convention gotcha preference " +
  "branch commit merge review test fixture mock latency throughput p95 error logging audit redact secret config env port").split(" ");
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const words = (n) => Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(" ");

const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
function summary(name, lat, ms) {
  const s = [...lat].sort((a, b) => a - b);
  return { phase: name, n: s.length, "req/s": +(s.length / (ms / 1000)).toFixed(1), p50: +pct(s, 50).toFixed(1), p95: +pct(s, 95).toFixed(1), p99: +pct(s, 99).toFixed(1) };
}

/** Runs fn n times with `conc` in flight; meanwhile probes /health every 50 ms (event-loop stall detector). */
async function phase(name, n, conc, fn) {
  n = Math.max(conc, Math.round(n * SCALE));
  const lat = [], probe = [];
  let i = 0, errors = 0, done = false;
  const prober = (async () => {
    while (!done) {
      const t = performance.now();
      await fetch(URL_ + "/health").catch(() => {});
      probe.push(performance.now() - t);
      await new Promise((r) => setTimeout(r, 50));
    }
  })();
  const t0 = performance.now();
  await Promise.all(Array.from({ length: conc }, async () => {
    while (i < n) {
      const k = i++, t = performance.now();
      try { await fn(k); } catch (e) { if (errors++ < 3) console.error(name, e.message); }
      lat.push(performance.now() - t);
    }
  }));
  const ms = performance.now() - t0;
  done = true;
  await prober;
  const r = summary(`${name} (c=${conc})`, lat, ms);
  const ps = [...probe].sort((a, b) => a - b);
  return { ...r, errors, "health p95": +pct(ps, 95).toFixed(1) };
}

async function main() {
  const { bootstrap } = require("../dist/admin");
  const { embed, warmModel } = require("../dist/embed");
  const { pool } = require("../dist/db");

  console.log(`${os.cpus()[0].model} · ${os.cpus().length} logical CPUs · Node ${process.version} · ${os.platform()}\n`);

  // 1. Embedder alone, in this process (same code the server runs).
  await warmModel();
  const short = words(40), long = words(600);
  const timeIt = async (label, n, conc, text) => {
    n = Math.max(conc, Math.round(n * SCALE));
    let i = 0;
    const lat = [];
    const t0 = performance.now();
    await Promise.all(Array.from({ length: conc }, async () => {
      while (i++ < n) { const t = performance.now(); await embed(text + i, "passage"); lat.push(performance.now() - t); }
    }));
    return summary(label, lat, performance.now() - t0);
  };
  console.log("Embedder (in-process, ms per embedding)");
  console.table([
    await timeIt("short ~40 words, sequential", 200, 1, short),
    await timeIt("short ~40 words, 8 at once", 400, 8, short),
    await timeIt("long 512 tokens, sequential", 50, 1, long),
    await timeIt("long 512 tokens, 8 at once", 100, 8, long),
  ]);

  // 2. HTTP against the running server.
  const org = await bootstrap(`Bench ${Date.now()}`, `bench${Date.now()}@example.com`);
  await pool.end();
  const H = { authorization: `Bearer ${org.token}`, "content-type": "application/json" };
  const call = async (path, init) => {
    const r = await fetch(URL_ + path, { headers: H, ...init });
    if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`);
    return r.json();
  };
  const ids = [];
  const save = async () => {
    const m = await call("/v1/memories", { method: "POST", body: JSON.stringify({ title: words(6), content: words(60), kind: "note" }) });
    ids.push(m.id);
  };
  const search = () => call(`/v1/memories/search?q=${encodeURIComponent(words(5))}&limit=8`);

  const rows = [];
  rows.push(await phase("health (no auth, no DB)", 2000, 16, () => fetch(URL_ + "/health").then((r) => r.json())));
  rows.push(await phase("save (embed + insert)", 1000, 8, save));
  rows.push(await phase("get by id (auth + DB, no embed)", 2000, 16, (k) => call(`/v1/memories/${ids[k % ids.length]}`)));
  rows.push(await phase("search (embed + hybrid SQL)", 200, 1, search));
  rows.push(await phase("search", 800, 8, search));
  rows.push(await phase("search", 1600, 32, search));
  rows.push(await phase("mixed 80% search / 20% save", 1600, 16, (k) => (k % 5 === 0 ? save() : search())));
  console.log(`\nHTTP against ${URL_} (latency in ms; "health p95" = /health latency while the phase runs: high means the event loop was blocked)`);
  console.table(rows);
  console.log(`Memories in the bench org after the run: ${ids.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
