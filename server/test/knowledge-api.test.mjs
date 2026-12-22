// Knowledge graph end to end: memory writes -> outbox -> worker (extract, reconcile) -> FalkorDB -> API.
// Needs Postgres and FalkorDB:
//   DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test FLASHMEMORY_FALKORDB_URL=redis://localhost:6380 npm test
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";

// A stand-in for OpenRouter: answers knowledge extraction per source title.
const llm = { calls: 0, status: 200, headers: {}, replies: {} };
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    llm.calls++;
    const user = JSON.parse(body).messages.at(-1).content;
    const title = /<title>([^<]*)<\/title>/.exec(user)?.[1] ?? "";
    res.statusCode = llm.status;
    for (const [k, v] of Object.entries(llm.headers)) res.setHeader(k, v);
    res.setHeader("content-type", "application/json");
    const reply = JSON.stringify(llm.replies[title] ?? { entities: [], claims: [] });
    res.end(JSON.stringify(llm.status === 200 ? { choices: [{ message: { content: reply } }] } : { error: { message: "Rate limit exceeded" } }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
mock.unref();
process.env.OPENROUTER_API_KEY = "test-key";
process.env.FLASHMEMORY_LLM_URL = `http://127.0.0.1:${mock.address().port}`;
process.env.FLASHMEMORY_EXTRACT_MODEL = "test/model";
// The test DB may hold events left by other suites; their extraction must not use up the budget.
process.env.FLASHMEMORY_EXTRACT_PER_MINUTE = "100000";

const require = createRequire(import.meta.url);
require("reflect-metadata");

const ready = process.env.DATABASE_URL && process.env.FLASHMEMORY_FALKORDB_URL;
const { engineAvailable, engineError } = require("../dist/knowledge/engine.js");
const skip = !engineAvailable() ? engineError() : !ready && "DATABASE_URL and FLASHMEMORY_FALKORDB_URL not set";
test("knowledge graph API", { skip }, async (t) => {
  const { createApp } = require("../dist/app.js");
  const { assertSafeRole, migrate, pool } = require("../dist/db.js");
  const { bootstrap } = require("../dist/admin.js");
  const { resetRateLimit } = require("../dist/llm.js");
  const { runKnowledgeOnce } = require("../dist/knowledge/worker.js");
  const { closeGraph } = require("../dist/knowledge/graph.js");

  await assertSafeRole();
  await migrate();
  const app = await createApp();
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  t.after(async () => {
    await app.close();
    await closeGraph();
    await pool.end();
  });
  const drain = async () => {
    resetRateLimit();
    while (await runKnowledgeOnce()) {}
  };

  const run = Date.now().toString(36);
  const as = (token) => async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const q = (s) => encodeURIComponent(s);

  const alice = as((await bootstrap(`KG ${run}`, `alice-${run}@kg.test`)).token);
  const eve = as((await bootstrap(`KG other ${run}`, `eve-${run}@other.test`)).token);
  for (const who of ["carol", "dave"]) assert.equal((await alice("POST", "/v1/admin/users", { email: `${who}-${run}@kg.test` })).status, 201);
  const tokenFor = async (who) => as((await alice("POST", "/v1/tokens", { email: `${who}-${run}@kg.test` })).body.token);
  const carol = await tokenFor("carol");
  const dave = await tokenFor("dave");
  assert.equal((await alice("POST", "/v1/admin/projects", { name: "infra" })).status, 201);
  assert.equal((await alice("PUT", "/v1/admin/projects/infra/members", { email: `carol-${run}@kg.test` })).status, 200);

  const ent = [{ name: "Dental AI", type: "PROJECT", aliases: ["dentai"] }];
  const gpu = (object, o = {}) => ({ subject: "Dental AI", predicate: "uses_gpu_instance", object, scope: "production", cardinality: "one", confidence: 0.9, importance: 8, ...o });
  llm.replies["GPU fleet"] = { entities: ent, claims: [gpu("G6e", { evidence: "Dental AI uses G6e instances" })] };

  // ---- save -> outbox -> graph
  const saved = await carol("POST", "/v1/memories", { project: "infra", title: "GPU fleet", content: "Dental AI uses G6e instances in production. Pool size is GPU_POOL_SIZE.", kind: "fact" });
  assert.equal(saved.status, 201);
  const v1 = saved.body.id;
  const ev = await pool.query("SELECT type, status FROM kg_events WHERE source_id = $1", [v1]);
  assert.deepEqual(ev.rows, [{ type: "ingest", status: "pending" }], "queued in the same transaction as the memory");
  await drain();

  let r = await carol("GET", `/v1/knowledge/search?q=${q("which GPU does Dental AI use")}&project=infra`);
  assert.equal(r.status, 200);
  let c = r.body.claims.find((x) => x.value === "G6e");
  assert.ok(c, JSON.stringify(r.body));
  assert.equal(c.status, "ACTIVE");
  assert.equal(c.space, "workspace:infra");
  assert.equal(c.sources[0].memoryId, v1);
  assert.equal(c.sources[0].quote, "Dental AI uses G6e instances");
  const spaceId = c.spaceId;

  // ---- an edit that changes the value supersedes; history is kept
  llm.replies["GPU fleet"] = { entities: ent, claims: [gpu("A100", { change: true, valid_from: "2026-12-01", evidence: "moved to A100" })] };
  const v2 = (await carol("PUT", `/v1/memories/${v1}`, { content: "Dental AI moved to A100 instances in production on 2026-12-01." })).body.id;
  await drain();
  r = await carol("GET", `/v1/knowledge/search?q=${q("which GPU does Dental AI use")}&project=infra`);
  assert.deepEqual(r.body.claims.filter((x) => x.entity.name === "Dental AI").map((x) => `${x.value}:${x.status}`), ["A100:ACTIVE"]);
  r = await carol("GET", `/v1/knowledge/search?q=${q("which GPU does Dental AI use")}&project=infra&history=true`);
  c = r.body.claims.find((x) => x.value === "G6e");
  assert.equal(c.status, "SUPERSEDED");
  assert.equal(c.validUntil, "2026-12-01T00:00:00.000Z");
  const h = await carol("GET", `/v1/knowledge/claims/${c.claimId}/history?space=${spaceId}`);
  assert.equal(h.status, 200);
  assert.deepEqual(h.body.timeline.map((x) => `${x.value}:${x.status}`), ["G6e:SUPERSEDED", "A100:ACTIVE"]);
  const e = await carol("GET", `/v1/knowledge/entities/${c.entity.id}?space=${spaceId}`);
  assert.equal(e.body.name, "Dental AI");
  assert.ok(e.body.aliases.includes("dentai"));

  // ---- a conflicting statement at the same time: both kept, both disputed
  llm.replies["Other GPU note"] = { entities: ent, claims: [gpu("H100")] };
  const other = (await carol("POST", "/v1/memories", { project: "infra", title: "Other GPU note", content: "Dental AI uses H100 in production." })).body.id;
  await drain();
  r = await carol("GET", `/v1/knowledge/search?q=${q("which GPU does Dental AI use")}&project=infra`);
  assert.deepEqual(r.body.claims.filter((x) => x.entity.name === "Dental AI").map((x) => `${x.value}:${x.status}`).sort(), ["A100:DISPUTED", "H100:DISPUTED"]);

  // ---- browsing (dashboard): entity list, and the entity's facts with their history
  const list = await carol("GET", `/v1/knowledge/entities?space=${spaceId}`);
  assert.equal(list.status, 200);
  const dental = list.body.entities.find((x) => x.name === "Dental AI");
  assert.ok(dental && dental.claims >= 3 && dental.disputed === 2 && dental.replaced === 1, JSON.stringify(dental));
  assert.ok(list.body.types.some((t) => t.n > 0));
  assert.equal((await carol("GET", `/v1/knowledge/entities?space=${spaceId}&q=dental`)).body.entities[0].name, "Dental AI");
  assert.equal((await carol("GET", `/v1/knowledge/entities?space=${spaceId}&q=no-such-thing`)).body.total, 0);
  assert.equal((await eve("GET", `/v1/knowledge/entities?space=${spaceId}`)).status, 404);
  const detail = await carol("GET", `/v1/knowledge/entities/${dental.id}?space=${spaceId}`);
  const fact = detail.body.facts.find((f) => f.timeline.some((x) => x.value === "G6e"));
  assert.equal(fact.disputed, true);
  assert.deepEqual(fact.timeline.map((x) => `${x.value}:${x.status}`).slice(0, 2), ["G6e:SUPERSEDED", "A100:DISPUTED"]);
  assert.equal(fact.current.length, 2);
  const pic = await carol("GET", `/v1/knowledge/graph?space=${spaceId}`);
  assert.equal(pic.status, 200);
  assert.ok(pic.body.nodes.some((n) => n.id === dental.id && n.disputed === 2));
  for (const e of pic.body.edges) {
    assert.ok(pic.body.nodes.some((n) => n.id === e.source) && pic.body.nodes.some((n) => n.id === e.target), "edge to a node not in the picture");
    assert.ok(e.kind === "together" || ["ACTIVE", "DISPUTED", "UNVERIFIED", null].includes(e.status));
  }
  assert.equal((await carol("GET", `/v1/knowledge/graph?space=${spaceId}&limit=1`)).body.nodes.length, 1);
  assert.equal((await eve("GET", `/v1/knowledge/graph?space=${spaceId}`)).status, 404);

  // ---- isolation: not a project member, another organization, guessed ids
  r = await dave("GET", `/v1/knowledge/search?q=${q("Dental AI GPU")}&scope=all`);
  assert.equal(r.body.claims.length, 0);
  r = await eve("GET", `/v1/knowledge/search?q=${q("Dental AI GPU")}&scope=all`);
  assert.equal(r.body.claims.length, 0);
  assert.equal((await eve("GET", `/v1/knowledge/entities/${c.entity.id}?space=${spaceId}`)).status, 404);
  assert.equal((await dave("GET", `/v1/knowledge/claims/${c.claimId}/history?space=${spaceId}`)).status, 404);
  assert.equal((await eve("GET", `/v1/knowledge/sources/${v2}`)).status, 404);

  // ---- documents: stored once, exact identifier lookup, original text kept
  const doc = { project: "infra", title: "GPU runbook", content: "To resize the pool, change GPU_POOL_SIZE in deploy/gpu.yaml and redeploy." };
  const d1 = await carol("POST", "/v1/knowledge/ingest", doc);
  assert.equal(d1.status, 202);
  assert.equal(d1.body.duplicate, false);
  const d2 = await carol("POST", "/v1/knowledge/ingest", doc);
  assert.equal(d2.body.duplicate, true);
  assert.equal(d2.body.source_id, d1.body.source_id);
  await drain();
  r = await carol("GET", `/v1/knowledge/search?q=GPU_POOL_SIZE&project=infra`);
  assert.equal(r.body.mode, "exact");
  assert.ok(r.body.passages.some((p) => p.sourceId === d1.body.source_id));
  const src = await carol("GET", `/v1/knowledge/sources/${d1.body.source_id}`);
  assert.equal(src.body.content, doc.content);
  assert.equal(src.body.events.at(-1).status, "applied");

  // ---- forget: the deleted memory's claims are gone and the dispute is lifted
  assert.equal((await carol("DELETE", `/v1/memories/${v2}`)).status, 200);
  await drain();
  r = await carol("GET", `/v1/knowledge/search?q=${q("which GPU does Dental AI use")}&project=infra&history=true`);
  assert.deepEqual(r.body.claims.filter((x) => x.entity.name === "Dental AI").map((x) => `${x.value}:${x.status}`), ["H100:ACTIVE"]);
  assert.ok(!r.body.passages.some((p) => p.memoryId === v1 || p.memoryId === v2));

  // ---- rebuild from the durable record replays stored extractions: no new LLM calls
  const before = (await carol("GET", `/v1/knowledge/search?q=${q("which GPU does Dental AI use")}&project=infra`)).body.claims.map((x) => `${x.value}:${x.status}`);
  const calls = llm.calls;
  assert.equal((await dave("POST", "/v1/knowledge/rebuild", { space: spaceId })).status, 403);
  const rb = await carol("POST", "/v1/knowledge/rebuild", { space: spaceId });
  assert.equal(rb.status, 202);
  assert.equal(rb.body.queued, 2, "the remaining memory and the document");
  await drain();
  assert.equal(llm.calls, calls);
  const after = (await carol("GET", `/v1/knowledge/search?q=${q("which GPU does Dental AI use")}&project=infra`)).body.claims.map((x) => `${x.value}:${x.status}`);
  assert.deepEqual(after, before);

  // ---- provider 429: the event waits without using an attempt, then applies
  llm.status = 429;
  llm.headers = { "retry-after": "1" };
  llm.replies["Late note"] = { entities: ent, claims: [gpu("L4", { scope: "staging" })] };
  const late = (await carol("POST", "/v1/memories", { project: "infra", title: "Late note", content: "Dental AI uses L4 in staging." })).body.id;
  resetRateLimit();
  while (await runKnowledgeOnce()) {}
  let lateEv = (await pool.query("SELECT status, attempts FROM kg_events WHERE source_id = $1", [late])).rows[0];
  assert.deepEqual(lateEv, { status: "pending", attempts: 0 });
  llm.status = 200;
  llm.headers = {};
  await pool.query("UPDATE kg_events SET next_attempt_at = now() WHERE source_id = $1", [late]);
  await drain();
  lateEv = (await pool.query("SELECT status FROM kg_events WHERE source_id = $1", [late])).rows[0];
  assert.equal(lateEv.status, "applied");

  // ---- status
  const st = await carol("GET", "/v1/knowledge/status");
  const mine = st.body.spaces.find((s) => s.id === spaceId);
  assert.equal(st.body.enabled, true);
  assert.equal(mine.pending, 0);
  assert.equal(mine.dead, 0);
  assert.ok(mine.revision > 0);

  // ---- daily sync: a memory missing from the graph (saved while it was off), a source extracted without
  // an LLM, and a failed event are all repaired by one run
  const { syncGraph } = require("../dist/knowledge/sync.js");
  const asWorkerSql = async (sql, params) => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.kg_worker', 'on', true)");
      const r = await c.query(sql, params);
      await c.query("COMMIT");
      return r;
    } finally {
      c.release();
    }
  };
  llm.replies["Saved while the graph was off"] = { entities: [{ name: "Orbit CRM", type: "PRODUCT", aliases: [] }], claims: [{ subject: "Orbit CRM", predicate: "renewal_date", object: "2027-04-30", cardinality: "one", confidence: 0.9, importance: 7 }] };
  const offline = (await carol("POST", "/v1/memories", { project: "infra", title: "Saved while the graph was off", content: "Orbit CRM renews on 2027-04-30." })).body.id;
  await asWorkerSql("DELETE FROM kg_events WHERE source_id = $1", [offline]);
  await asWorkerSql("DELETE FROM kg_sources WHERE id = $1", [offline]);
  await asWorkerSql("UPDATE kg_sources SET extraction_model = NULL WHERE id = $1", [other]); // a current memory
  await pool.query("UPDATE kg_events SET status = 'dead', attempts = 5 WHERE source_id = $1", [late]);
  const sync = await syncGraph({ spaces: [spaceId] });
  assert.deepEqual(sync, { backfilled: 1, reextracted: 1, retried: 1 });
  assert.deepEqual(await syncGraph({ spaces: [spaceId] }), { backfilled: 0, reextracted: 0, retried: 0 }); // nothing left to repair
  await drain();
  r = await carol("GET", `/v1/knowledge/search?q=${q("when does Orbit CRM renew")}&project=infra`);
  assert.ok(r.body.claims.some((x) => x.entity.name === "Orbit CRM" && x.value === "2027-04-30"), JSON.stringify(r.body.claims.map((x) => x.value)));
  const st2 = await carol("GET", "/v1/knowledge/status");
  assert.equal(st2.body.spaces.find((s) => s.id === spaceId).dead, 0);
  assert.equal(st2.body.lastSync.backfilled, 0); // the last run had nothing to do
  void other;
});
