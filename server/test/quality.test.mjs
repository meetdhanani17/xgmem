// Duplicates (update on save, review, merge, undo), merged search, trust and time notes, through the API.
//   DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test FLASHMEMORY_FALKORDB_URL=redis://localhost:6380 npm test
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";

const replies = {}; // knowledge extraction per memory title
let captured = "{}"; // reply to session capture
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    const title = /<title>([^<]*)<\/title>/.exec(JSON.parse(body).messages.at(-1).content)?.[1];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: title === undefined ? captured : JSON.stringify(replies[title] ?? { entities: [], claims: [] }) } }] }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
mock.unref();
process.env.OPENROUTER_API_KEY = "test-key";
process.env.FLASHMEMORY_LLM_URL = `http://127.0.0.1:${mock.address().port}`;
process.env.FLASHMEMORY_EXTRACT_MODEL = "test/model";
process.env.FLASHMEMORY_EXTRACT_PER_MINUTE = "100000";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { compare } = require("../dist/dedupe.js");

test("compare: the words decide what is the same", () => {
  const v = (a, b, o = {}) => compare({ title: a[0], content: a[1], origin: o.old ?? "USER_ASSERTED" }, { title: b[0], content: b[1], origin: o.next ?? "USER_ASSERTED" }).decision;
  // The same thing in other words, or a new value under the same title.
  assert.equal(v(["Payments", "We use Stripe for payments."], ["Payments", "we use stripe for payments"]), "covered");
  assert.equal(v(["Riya's role", "Riya leads the hiring team."], ["Hiring lead", "The hiring team is led by Riya."]), "update");
  assert.equal(v(["API rate limit", "The API allows 60 requests per minute."], ["API rate limit", "The API allows 120 requests per minute."]), "update");
  // Different things that read alike.
  for (const [a, b] of [
    [["Refunds EU", "Customers in the EU can get a refund within 30 days."], ["Refunds US", "Customers in the US can get a refund within 30 days."]],
    [["Light theme button", "In the light theme the primary button is purple."], ["Dark theme button", "In the dark theme the primary button is purple."]],
    [["Input limit", "The upload limit is the maximum input size."], ["Output limit", "The upload limit is the maximum output size."]],
    [["Checkout", "The new checkout is enabled in production."], ["Wholesale checkout", "The new checkout is not enabled in production."]],
    [["Staging", "The database runs on db-staging.internal."], ["Production", "The database runs on db-prod.internal."]],
  ]) {
    assert.equal(v(a, b), "different", `${a[0]} / ${b[0]}`);
    assert.equal(v(b, a), "different", `${b[0]} / ${a[0]}`);
  }
  // An assistant's conclusion never replaces what a person said.
  assert.equal(v(["Billing owner", "Billing is owned by Priya."], ["Billing owner", "Billing is owned by Ravi."], { next: "AGENT_INFERRED" }), "different");
});

test("a kind of thing is asked for, not just mentioned", () => {
  const { mainlyAsksKind } = require("../dist/knowledge/retrieve.js");
  for (const q of ["which books have I researched", "what are my projects and their tech stacks", "list the people I work with"]) assert.ok(mainlyAsksKind(q), q);
  for (const q of ["Email privacy the handling instructions for the customer copy request received this morning", "Create a short archive document with the planned merge timing before the March outage", "zxqv"]) assert.ok(!mainlyAsksKind(q), q);
  assert.ok(!mainlyAsksKind(""));
});

const ready = process.env.DATABASE_URL && process.env.FLASHMEMORY_FALKORDB_URL;
const { engineAvailable, engineError } = require("../dist/knowledge/engine.js");
const skip = !engineAvailable() ? engineError() : !ready && "DATABASE_URL and FLASHMEMORY_FALKORDB_URL not set";
test("memory quality", { skip }, async (t) => {
  const { createApp } = require("../dist/app.js");
  const { assertSafeRole, migrate, pool } = require("../dist/db.js");
  const { bootstrap } = require("../dist/admin.js");
  const { runOnce } = require("../dist/capture.js");
  const { runKnowledgeOnce } = require("../dist/knowledge/worker.js");
  const { syncGraph } = require("../dist/knowledge/sync.js");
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
    while (await runKnowledgeOnce()) {}
  };
  const run = Date.now().toString(36);
  const as = (token) => async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const boss = await bootstrap(`Quality ${run}`, `alice-${run}@q.test`);
  const alice = as(boss.token);
  const eve = as((await bootstrap(`Quality other ${run}`, `eve-${run}@q.test`)).token);
  assert.equal((await alice("POST", "/v1/admin/users", { email: `carol-${run}@q.test` })).status, 201);
  const carol = as((await alice("POST", "/v1/tokens", { email: `carol-${run}@q.test` })).body.token);
  for (const name of ["shop", "blog"]) assert.equal((await alice("POST", "/v1/admin/projects", { name })).status, 201);
  const save = async (title, content, o = {}, who = alice) => {
    const r = await who("POST", "/v1/memories", { title, content, origin: "USER_ASSERTED", applies_to: "everywhere", ...o });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body;
  };
  const get = async (id, who = alice) => (await who("GET", `/v1/memories/${id}`)).body;
  const find = async (q, who = alice, extra = "") => (await who("GET", `/v1/memories/search?q=${encodeURIComponent(q)}${extra}`)).body;
  const facts = async (q, who = alice) => (await who("GET", `/v1/knowledge/search?q=${encodeURIComponent(q)}`)).body.claims;

  await t.test("saving the same thing again updates or confirms it, history kept", async () => {
    const first = await save("Hiring lead", "Riya leads the hiring team.");
    assert.equal(first.action, "created");
    const same = await save("Hiring lead", "Riya leads the hiring team.");
    assert.deepEqual([same.action, same.id], ["already_saved", first.id]);
    assert.ok((await get(first.id)).confirmed_at);
    const reworded = await save("Who leads hiring", "The hiring team is led by Riya.");
    assert.deepEqual([reworded.action, reworded.supersedes], ["updated", first.id]);
    assert.equal((await get(first.id)).status, "superseded");
    const kept = await save("Who leads hiring", "The hiring team is led by Riya.", { keep_separate: true });
    assert.equal(kept.action, "created");
    assert.equal((await alice("DELETE", `/v1/memories/${kept.id}`)).status, 200);
  });

  await t.test("never across people, workspaces or contexts", async () => {
    const text = ["Release day", "Releases go out every Thursday."];
    const everywhere = await save(...text);
    for (const [o, who] of [[{ workspace: "shop", scope: "workspace" }, alice], [{ workspace: "blog", scope: "workspace" }, alice], [{ workspace: "shop", applies_to: "this_workspace", scope: "personal" }, alice], [{}, carol], [{}, eve]])
      assert.equal((await save(...text, o, who)).action, "created");
    assert.equal((await get(everywhere.id)).confirmed_at, null);
  });

  await t.test("two saves at the same moment leave one memory", async () => {
    const r = await Promise.all(Array.from({ length: 4 }, () => save("Parking", "Visitors park on level 2 of the garage.")));
    assert.equal(new Set(r.map((x) => x.id)).size, 1);
    assert.equal(r.filter((x) => x.action === "created").length, 1);
  });

  await t.test("captured memories: a repeat confirms, a new value replaces once approved", async () => {
    const old = await save("Upload limit", "The upload limit is 10 MB per file.");
    const capture = async (n, memories) => {
      captured = JSON.stringify({ memories });
      await alice("POST", "/v1/capture", { sessionId: `${run}-${n}`, agent: "claude-code", content: "USER: hi\nASSISTANT: noted", end: true });
      while (await runOnce()) {}
      return (await alice("GET", "/v1/inbox")).body;
    };
    const m = (content) => ({ title: "Upload limit", content, kind: "fact", scope: "personal", confidence: 0.7 });
    assert.equal((await capture(1, [m("The upload limit is 10 MB per file.")])).length, 0);
    assert.ok((await get(old.id)).confirmed_at);
    const [pending] = await capture(2, [m("The upload limit is 25 MB per file.")]);
    assert.ok(pending, "a new value waits for review");
    assert.equal((await get(old.id)).status, "active");
    const ok = await alice("POST", `/v1/memories/${pending.id}/approve`, {});
    assert.equal(ok.body.supersedes, old.id);
    assert.equal((await get(old.id)).status, "superseded");
  });

  const E = (name, type) => ({ name, type, aliases: [] });
  const C = (subject, predicate, object, o = {}) => ({ subject, predicate, object, object_is_entity: false, scope: null, cardinality: "one", valid_from: null, change: false, confidence: 1, importance: 7, evidence: null, ...o });

  await t.test("existing duplicates: listed, merged by a person, restored", async () => {
    const x = { entities: [E("Kiln", "PROJECT")], claims: [C("Kiln", "hosted_on", "Fly.io")] };
    const texts = [["Kiln hosting", "Kiln is hosted on Fly.io in the Mumbai region."], ["Where Kiln is hosted", "Kiln hosting: Fly.io, Mumbai region."], ["Hosting of Kiln", "Kiln is on Fly.io, hosted in the Mumbai region."]];
    const ids = [];
    for (const [title, content] of texts) {
      replies[title] = x;
      ids.push((await save(title, content, { keep_separate: true, origin: "AGENT_INFERRED" })).id);
    }
    await drain();
    const [before] = await facts("Kiln hosted_on");
    assert.equal(before.trust.independent, 1, "copies are one source");
    assert.notEqual(before.trust.level, "high");
    const hit = (await find("where is Kiln hosted")).filter((h) => ids.includes(h.id));
    assert.equal(hit.length, 1, "copies share one place in search");
    assert.equal(hit[0].duplicates.length, 2);

    const group = async (who = alice) => (await who("GET", "/v1/memories/duplicates")).body.groups.find((g) => g.memories.some((m) => ids.includes(m.id)));
    const g = await group();
    assert.deepEqual(g.memories.map((m) => m.id).sort(), [...ids].sort());
    assert.ok(ids.includes(g.keep));
    for (const who of [carol, eve]) {
      assert.equal(await group(who), undefined);
      assert.equal((await who("POST", "/v1/memories/duplicates/merge", { keep: ids[0], remove: [ids[1]] })).status, 404);
      assert.equal((await who("POST", "/v1/memories/duplicates/dismiss", { ids })).status, 404);
    }
    assert.equal((await alice("POST", "/v1/memories/duplicates/merge", { keep: ids[0], remove: [ids[0]] })).status, 400);
    assert.deepEqual((await alice("POST", "/v1/memories/duplicates/merge", { keep: ids[0], remove: ids.slice(1) })).body, { kept: ids[0], merged: 2 });
    await drain();
    await syncGraph(); // the daily sync must not bring them back
    await drain();
    assert.equal(await group(), undefined);
    assert.deepEqual((await facts("Kiln hosted_on"))[0].sources.map((s) => s.memoryId), [ids[0]]);
    assert.equal((await get(ids[1])).merged_into, ids[0]);

    assert.equal((await carol("POST", `/v1/memories/${ids[1]}/separate`)).status, 404);
    assert.equal((await alice("POST", `/v1/memories/${ids[1]}/separate`)).status, 200);
    await drain();
    assert.equal((await get(ids[1])).status, "active");
    assert.equal(await group(), undefined, "separated memories are not suggested again");
    assert.equal((await facts("Kiln hosted_on"))[0].sources.length, 2);
    // Forgetting a memory forgets what was merged into it.
    assert.equal((await alice("DELETE", `/v1/memories/${ids[0]}`)).status, 200);
    assert.equal((await alice("GET", `/v1/memories/${ids[2]}`)).status, 404);
    assert.equal((await alice("GET", `/v1/memories/${ids[1]}`)).status, 200);
  });

  await t.test("undoing an automatic update makes the old fact current again", async () => {
    const team = (o) => ({ entities: [E("Lumen", "PROJECT")], claims: [C("Lumen", "max_seats", o, { cardinality: "many" })] });
    replies["Lumen seats"] = team("40 seats");
    const old = await save("Lumen seats", "Lumen plans have 40 seats at most.");
    await drain();
    replies["Lumen seats"] = team("80 seats");
    const next = await save("Lumen seats", "Lumen plans have 80 seats at most.");
    assert.equal(next.action, "updated");
    await drain();
    const current = async () => (await facts("Lumen max_seats")).filter((c) => c.predicate === "max_seats" && c.status === "ACTIVE").map((c) => c.value).sort();
    assert.deepEqual(await current(), ["80 seats"]);
    // The mock answers by title only, so give the old text its own reply before it is read again.
    replies["Lumen seats"] = { entities: [E("Lumen", "PROJECT")], claims: [C("Lumen", "max_seats", "40 seats", { cardinality: "many" }), C("Lumen", "max_seats", "80 seats", { cardinality: "many" })] };
    assert.equal((await alice("POST", `/v1/memories/${old.id}/separate`)).status, 200);
    await drain();
    assert.deepEqual(await current(), ["40 seats", "80 seats"]);
    assert.equal((await get(next.id)).supersedes_id, null);
    assert.equal((await save("Lumen seats", "Lumen plans have 40 seats at most.")).action, "already_saved");
  });

  await t.test("search finds a memory only the graph connects, and never another person's", async () => {
    replies["Slow Productivity"] = { entities: [E("Slow Productivity", "DOCUMENT")], claims: [C("Slow Productivity", "written_by", "Cal Newport")] };
    const text = ["Slow Productivity", "Cal Newport: do fewer things, work at a natural pace, obsess over quality."];
    const mine = await save(...text);
    const hers = await save(...text, {}, carol);
    await drain();
    const found = (await find("which books have I researched")).map((h) => h.id);
    assert.ok(found.includes(mine.id) && !found.includes(hers.id));
    assert.equal((await find("which books have I researched", eve)).length, 0);
  });

  await t.test("plans, replaced values and old memories say so", async () => {
    const db = (o, x = {}) => ({ entities: [E("Orchard", "PROJECT")], claims: [C("Orchard", "database", o, x)] });
    replies["Orchard database at launch"] = db("MySQL", { state: "past" });
    replies["Orchard database"] = db("Postgres");
    replies["Orchard database plan"] = db("CockroachDB", { state: "planned" });
    const past = await save("Orchard database at launch", "During the first launch Orchard ran on MySQL.");
    const now = await save("Orchard database", "Orchard runs on Postgres in production.");
    const plan = await save("Orchard database plan", "Next year Orchard may move to CockroachDB.");
    await drain();
    const hits = await find("what database does Orchard use");
    const h = Object.fromEntries(hits.map((x) => [x.id, x]));
    assert.equal(hits[0].id, now.id);
    assert.equal(h[now.id].notes, undefined);
    assert.match(h[past.id].notes[0], /^outdated: Orchard database was MySQL; now Postgres/);
    assert.match(h[plan.id].notes[0], /^plan, not current: Orchard database CockroachDB/);
    const status = Object.fromEntries((await facts("Orchard database")).map((c) => [c.value, c.status]));
    assert.equal(status.Postgres, "ACTIVE");
    assert.equal(status.CockroachDB, "PLANNED");
    process.env.FLASHMEMORY_STALE_DAYS = "0.0000001"; // everything is old
    try {
      assert.match((await find("what database does Orchard use"))[0].notes.at(-1), /^possibly outdated/);
      assert.equal((await facts("Orchard database"))[0].trust.stale, true);
    } finally {
      delete process.env.FLASHMEMORY_STALE_DAYS;
    }
  });

  await t.test("one replaced detail does not count against the rest of a memory", async () => {
    replies["Willow setup"] = { entities: [E("Willow", "PROJECT")], claims: [C("Willow", "hosting", "Heroku", { state: "past" }), C("Willow", "lead", "Tomas")] };
    replies["Willow hosting"] = { entities: [E("Willow", "PROJECT")], claims: [C("Willow", "hosting", "Render")] };
    replies["Willow first host"] = { entities: [E("Willow", "PROJECT")], claims: [C("Willow", "hosting", "Fly", { state: "past" })] };
    const mixed = await save("Willow setup", "Tomas leads Willow. It was hosted on Heroku at first.");
    await save("Willow hosting", "Willow is hosted on Render.");
    const gone = await save("Willow first host", "Willow was hosted on Fly for a week.");
    await drain();
    const { memoryStates } = require("../dist/knowledge/index.js");
    const s = await memoryStates({ userId: boss.userId, orgId: boss.orgId, role: "owner" }, [mixed.id, gone.id]);
    assert.equal(s.get(mixed.id).outdated, false);
    assert.match(s.get(mixed.id).notes[0], /^outdated: Willow hosting was Heroku/); // still said
    assert.equal(s.get(gone.id).outdated, true);
  });

  await t.test("search keeps working when the graph is unreachable", async () => {
    await closeGraph();
    const url = process.env.FLASHMEMORY_FALKORDB_URL;
    process.env.FLASHMEMORY_FALKORDB_URL = "redis://127.0.0.1:1";
    try {
      assert.ok((await find("who leads hiring")).some((h) => h.title === "Who leads hiring"));
    } finally {
      await closeGraph();
      process.env.FLASHMEMORY_FALKORDB_URL = url;
    }
  });
});
