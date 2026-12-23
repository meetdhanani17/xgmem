// End-to-end checks against a real Postgres + pgvector (docker compose up -d db).
// DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test npm test
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";

// A stand-in for OpenRouter: records what it was sent and answers with fixed extractions.
const llm = { requests: [], reply: "", status: 200, headers: {} };
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    llm.requests.push(JSON.parse(body));
    res.statusCode = llm.status;
    for (const [k, v] of Object.entries(llm.headers)) res.setHeader(k, v);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(llm.status === 200 ? { choices: [{ message: { content: llm.reply } }] } : { error: { message: "Rate limit exceeded" } }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
mock.unref(); // never keeps the test process alive
process.env.OPENROUTER_API_KEY = "test-key";
process.env.FLASHMEMORY_LLM_URL = `http://127.0.0.1:${mock.address().port}`;
process.env.FLASHMEMORY_EXTRACT_MODEL = "test/model";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { createApp } = require("../dist/app.js");
const { assertSafeRole, migrate, pool } = require("../dist/db.js");
const { bootstrap } = require("../dist/admin.js");
const { normalizeRemote } = require("../dist/memories.js");
const { redact } = require("../dist/redact.js");
const { parseItems } = require("../dist/llm.js");
const { runOnce, resetRateLimit } = require("../dist/capture.js");

test("redact", () => {
  const fake = {
    aws: "AKIA" + "ABCDEFGHIJKLMNOP",
    gh: "ghp_" + "a".repeat(36),
    pw: "password=" + "hunter2hunter2",
    key: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
    url: "postgres://app:" + "s3cretpass" + "@db:5432/x",
  };
  const { text, found } = redact(Object.values(fake).join("\n"));
  for (const v of ["ABCDEFGHIJKLMNOP", "a".repeat(36), "hunter2hunter2", "abc\n", "s3cretpass"]) assert.ok(!text.includes(v), v);
  assert.deepEqual(Object.keys(found).sort(), ["aws-access-key", "github-token", "private-key", "secret-value", "url-credentials"]);
  assert.equal(redact("password_hash text NOT NULL").text, "password_hash text NOT NULL"); // no false positive
});

test("parseItems is lenient", () => {
  const items = parseItems('Sure! {"memories":[{"title":"Use pnpm","content":"The repo uses pnpm workspaces.","kind":"weird","scope":"project","confidence":"0.9"},{"title":"x"}]} done');
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "note");
  assert.equal(items[0].confidence, 0.9);
  assert.deepEqual(parseItems("no json here"), []);
});

test("normalizeRemote", () => {
  for (const r of [
    "git@github.com:Acme/Payments.git",
    "https://github.com/acme/payments",
    "https://user:tok@github.com/Acme/payments.git/",
    "ssh://git@github.com:22/acme/payments.git",
    "https://www.github.com/acme/payments",
  ])
    assert.equal(normalizeRemote(r), "github.com/acme/payments", r);
});

test("server", { skip: !process.env.DATABASE_URL && "DATABASE_URL not set" }, async (t) => {
  await assertSafeRole();
  await migrate();
  const app = await createApp();
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  t.after(async () => {
    await app.close();
    await pool.end();
  });

  const run = Date.now().toString(36);
  const as = (token) => async (method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };

  // Org "acme": alice (owner), carol and dave (members). Org "other": eve.
  const alice = as((await bootstrap(`Acme ${run}`, `alice-${run}@acme.test`)).token);
  const eve = as((await bootstrap(`Other ${run}`, `eve-${run}@other.test`)).token);
  for (const who of ["carol", "dave"]) assert.equal((await alice("POST", "/v1/admin/users", { email: `${who}-${run}@acme.test` })).status, 201);
  const tokenFor = async (who) => as((await alice("POST", "/v1/tokens", { email: `${who}-${run}@acme.test` })).body.token);
  const carol = await tokenFor("carol");
  const dave = await tokenFor("dave");

  assert.equal((await alice("POST", "/v1/admin/projects", { name: "payments" })).status, 201);
  assert.equal((await alice("POST", "/v1/admin/projects", { name: "web" })).status, 201);
  assert.equal((await alice("PUT", "/v1/admin/projects/payments/members", { email: `carol-${run}@acme.test` })).status, 200);
  assert.equal((await alice("PUT", "/v1/admin/projects/web/members", { email: `dave-${run}@acme.test` })).status, 200);
  const repo = `git@github.com:Acme/Payments-${run}.git`;
  assert.equal((await alice("POST", "/v1/admin/projects/payments/repositories", { remote: repo })).status, 201);
  // Eve is not in acme: the composite FK refuses her as a project member.
  assert.equal((await alice("PUT", "/v1/admin/projects/payments/members", { email: `eve-${run}@other.test` })).status, 400);

  const saved = await carol("POST", "/v1/memories", {
    repo: `https://github.com/acme/payments-${run}`,
    title: "Prisma errors in the payments API",
    content: "Catch PrismaClientKnownRequestError code P2002 in src/payments/charge.ts and return 409; retries go through the SQS DLQ.",
    kind: "gotcha",
  });
  assert.equal(saved.status, 201);
  assert.equal(saved.body.space, "workspace:payments");
  const pid = saved.body.id;
  for (const [title, content] of [
    ["Logging", "Use pino with request ids; never log request bodies."],
    ["Deploys", "Deploy with CDK from the main branch only, after CI passes."],
    ["Queue retries", "Background jobs retry three times with exponential backoff."],
  ])
    await carol("POST", "/v1/memories", { project: "payments", title, content });

  await t.test("generic kinds and the workspace parameter (non-engineering teams)", async () => {
    const person = await carol("POST", "/v1/memories", {
      workspace: "payments",
      kind: "person",
      title: "Dana Lee, billing lead at Acme",
      content: "Dana Lee owns the Acme billing account; prefers email over calls; approves refunds above $5,000.",
    });
    assert.equal(person.status, 201);
    assert.equal(person.body.space, "workspace:payments");
    const task = await carol("POST", "/v1/memories", { scope: "workspace", workspace: "payments", kind: "task", title: "Send Acme the Q3 invoice", content: "Due 2026-10-05; Dana Lee is waiting for it." });
    assert.equal(task.status, 201);
    const hits = await carol("GET", `/v1/memories/search?q=${encodeURIComponent("who approves big refunds at Acme")}&workspace=payments&scope=workspace`);
    assert.equal(hits.status, 200);
    assert.ok(hits.body.some((h) => h.id === person.body.id && h.kind === "person" && h.space === "workspace:payments"));
    assert.equal((await carol("POST", "/v1/memories", { workspace: "payments", kind: "banana", title: "x", content: "y" })).status, 400);
    const spaces = await carol("GET", "/v1/spaces");
    assert.ok(spaces.body.some((s) => s.kind === "workspace" && s.name === "payments" && s.space === "workspace:payments"));
    for (const id of [person.body.id, task.body.id]) await carol("DELETE", `/v1/memories/${id}`);
  });

  await t.test("hybrid search: semantic and exact identifier", async () => {
    // Paraphrase sharing one word ("refund"/"charge"). A zero-overlap paraphrase like "how are database
    // unique violations handled" scores 0.564 and falls under the 0.58 floor: known trade-off, see bench/eval.mjs.
    const sem = await carol("GET", `/v1/memories/search?q=${encodeURIComponent("what error do we get when a charge is written twice")}&repo=${encodeURIComponent(repo)}`);
    assert.equal(sem.status, 200);
    assert.ok(sem.body.some((m) => m.id === pid));
    const exact = await carol("GET", `/v1/memories/search?q=PrismaClientKnownRequestError&project=payments`);
    assert.equal(exact.body[0].id, pid);
  });

  await t.test("gibberish matches nothing (vector similarity floor)", async () => {
    const r = await carol("GET", `/v1/memories/search?q=adadasdasdadasdadasd&scope=all`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, []);
  });

  await t.test("off-topic questions match nothing (stopwords are not matches)", async () => {
    for (const q of ["how do I train a pytorch model on GPU", "who won the cricket world cup"])
      assert.deepEqual((await carol("GET", `/v1/memories/search?q=${encodeURIComponent(q)}&scope=all`)).body, [], q);
  });

  await t.test("a fact at the end of a long memory is found by meaning (chunked embeddings)", async () => {
    const filler = Array.from({ length: 60 }, (_, i) => `Step ${i}: the deploy pipeline runs lint, unit tests and builds the container image.`).join("\n");
    const long = await carol("POST", "/v1/memories", {
      project: "payments",
      title: "Deploy pipeline notes",
      content: `${filler}\nAt the very end: the staging database is restored from the nightly snapshot every Sunday at 03:00 UTC.`,
    });
    assert.equal(long.status, 201);
    const r = await carol("GET", `/v1/memories/search?q=${encodeURIComponent("when does staging get its data refreshed from backups")}&project=payments`);
    assert.equal(r.body[0]?.id, long.body.id);
    assert.equal((await dave("GET", `/v1/memories/search?q=${encodeURIComponent("staging snapshot sunday")}&scope=all`)).body.filter((m) => m.id === long.body.id).length, 0);
  });

  await t.test("ssh host alias resolves by owner/repo path", async () => {
    const r = await carol("GET", `/v1/memories/search?q=PrismaClientKnownRequestError&repo=${encodeURIComponent(`git@github-work:acme/payments-${run}.git`)}`);
    assert.equal(r.body[0]?.id, pid);
  });

  await t.test("saving from an unregistered repo says so", async () => {
    const r = await carol("POST", "/v1/memories", { repo: `git@github.com:acme/unknown-${run}.git`, title: "Stray", content: "Saved from a repo with no project." });
    assert.equal(r.body.space, "personal");
    assert.match(r.body.notice, /not linked to any FlashMemory workspace/);
  });

  await t.test("non-members of the project never see it", async () => {
    assert.equal((await dave("GET", `/v1/memories/search?q=prisma&repo=${encodeURIComponent(repo)}`)).status, 404);
    assert.equal((await dave("GET", `/v1/memories/search?q=prisma&project=payments`)).status, 404);
    assert.equal((await dave("GET", `/v1/memories/search?q=${encodeURIComponent("prisma payments PrismaClientKnownRequestError")}&scope=all`)).body.filter((m) => m.id === pid).length, 0);
    assert.equal((await dave("GET", `/v1/memories/${pid}`)).status, 404);
    assert.equal((await dave("PUT", `/v1/memories/${pid}`, { content: "hijack" })).status, 404);
    assert.equal((await dave("DELETE", `/v1/memories/${pid}`)).status, 404);
    assert.equal((await dave("POST", "/v1/memories", { project: "payments", title: "x", content: "y" })).status, 404);
    // Org owner without project membership: org membership grants no project access.
    assert.equal((await alice("GET", `/v1/memories/${pid}`)).status, 200); // alice created the project, so she is its admin
    assert.equal((await alice("DELETE", `/v1/admin/projects/payments/members/alice-${run}@acme.test`)).status, 200);
    assert.equal((await alice("GET", `/v1/memories/${pid}`)).status, 404);
  });

  await t.test("personal memory is private, org memory needs an admin to write", async () => {
    const personal = await carol("POST", "/v1/memories", { scope: "personal", title: "Style", content: "I prefer early returns.", kind: "preference" });
    assert.equal(personal.body.space, "personal");
    assert.equal((await dave("GET", `/v1/memories/${personal.body.id}`)).status, 404);
    assert.equal((await alice("GET", `/v1/memories/${personal.body.id}`)).status, 404);
    assert.equal((await carol("POST", "/v1/memories", { scope: "organization", title: "x", content: "y" })).status, 403);
    const org = await alice("POST", "/v1/memories", { scope: "organization", title: "Security standard", content: "All services use TLS 1.2+ and KMS-encrypted storage." });
    assert.equal(org.status, 201);
    const seen = await dave("GET", `/v1/memories/search?q=${encodeURIComponent("TLS encryption standard")}`);
    const hit = seen.body.find((m) => m.id === org.body.id);
    assert.equal(hit?.origin, "ADMIN_APPROVED");
  });

  await t.test("another organization sees nothing", async () => {
    assert.equal((await eve("GET", `/v1/memories/${pid}`)).status, 404);
    const r = await eve("GET", `/v1/memories/search?q=PrismaClientKnownRequestError&scope=all`);
    assert.deepEqual(r.body, []);
    assert.equal((await eve("GET", `/v1/memories/search?q=x&project=payments`)).status, 404);
  });

  await t.test("update supersedes and keeps history; forget removes every version", async () => {
    const up = await carol("PUT", `/v1/memories/${pid}`, { content: "Catch PrismaClientKnownRequestError P2002 and return 409 Conflict." });
    assert.equal(up.status, 200);
    const old = await carol("GET", `/v1/memories/${pid}`);
    assert.equal(old.body.status, "superseded");
    assert.equal(old.body.superseded_by, up.body.id);
    assert.equal((await carol("PUT", `/v1/memories/${pid}`, { content: "again" })).status, 409);
    const hits = await carol("GET", `/v1/memories/search?q=PrismaClientKnownRequestError&project=payments`);
    assert.deepEqual(hits.body.filter((m) => [pid, up.body.id].includes(m.id)).map((m) => m.id), [up.body.id]);
    const del = await carol("DELETE", `/v1/memories/${up.body.id}`);
    assert.equal(del.body.deleted, 2);
    assert.equal((await carol("GET", `/v1/memories/${pid}`)).status, 404);
  });

  await t.test("row-level security holds even for raw SQL", async () => {
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM memories")).rows[0].n, 0);
  });

  await t.test("tokens: missing, revoked", async () => {
    assert.equal((await as("nope")("GET", "/v1/me")).status, 401);
    const t2 = await carol("POST", "/v1/tokens", { name: "laptop" });
    assert.equal((await as(t2.body.token)("GET", "/v1/me")).status, 200);
    assert.equal((await dave("DELETE", `/v1/tokens/${t2.body.id}`)).status, 404); // not dave's
    assert.equal((await carol("DELETE", `/v1/tokens/${t2.body.id}`)).status, 200);
    assert.equal((await as(t2.body.token)("GET", "/v1/me")).status, 401);
  });

  await t.test("MCP over Streamable HTTP", async () => {
    const tok = (await alice("POST", "/v1/tokens", { email: `carol-${run}@acme.test`, name: "mcp" })).body.token;
    const rpc = async (id, method, params) => {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      const text = await r.text();
      const json = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5);
      return JSON.parse(json);
    };
    const init = await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(init.result.serverInfo.name, "flashmemory");
    const tools = await rpc(2, "tools/list", {});
    const knowledgeTools = process.env.FLASHMEMORY_FALKORDB_URL ? ["ingest_document", "knowledge_history", "search_knowledge"] : [];
    assert.deepEqual(
      tools.result.tools.map((x) => x.name).sort(),
      ["create_project", "create_workspace", "find_duplicates", "forget_memory", "get_memory", "list_memory_spaces", "merge_duplicates", "save_memory", "search_memory", "update_memory", ...knowledgeTools].sort()
    );
    const s = await rpc(3, "tools/call", { name: "save_memory", arguments: { repo, title: "MCP note", content: "Saved over MCP via Streamable HTTP." } });
    assert.ok(!s.result.isError, JSON.stringify(s));
    const found = await rpc(4, "tools/call", { name: "search_memory", arguments: { repo, query: "saved over MCP" } });
    assert.match(found.result.content[0].text, /MCP note/);
    const denied = await rpc(5, "tools/call", { name: "save_memory", arguments: { scope: "organization", title: "x", content: "y" } });
    assert.equal(denied.result.isError, true);
    const noAdmin = await rpc(6, "tools/call", { name: "create_project", arguments: { name: `carol-proj-${run}` } });
    assert.equal(noAdmin.result.isError, true); // members can't create projects
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 401);
  });

  await t.test("personal memories: reusable know-how everywhere, project facts only in their project", async () => {
    // A content creator: client X reels (no git repo) and project Y recordings, plus a personal style.
    const xRepo = `git@github.com:alice/x-reels-${run}.git`; // never registered
    const style = await alice("POST", "/v1/memories", { title: "My reel editing style", kind: "preference",
      content: "Bold white captions with black stroke, 3-frame punch-in zoom on beats, warm LUT, whoosh SFX on cuts." });
    assert.equal(style.body.space, "personal");
    assert.equal(style.body.applies_to, "everywhere");
    const xFact = await alice("POST", "/v1/memories", { repo: xRepo, title: "Client X brand rules",
      content: "Client X reels: logo sting in the first 2 seconds, brand red #E63946 for captions, no music with lyrics." });
    assert.equal(xFact.body.space, "personal");
    assert.equal(xFact.body.applies_to, "this_workspace");
    assert.match(xFact.body.notice, /not linked to any FlashMemory workspace/);
    const tip = await alice("POST", "/v1/memories", { repo: xRepo, applies_to: "everywhere", title: "Caption timing technique",
      content: "Sync caption pop-ins two frames before the spoken word so they feel on time." });
    assert.equal(tip.body.applies_to, "everywhere");

    // An agent creates project Y (no repo) over MCP and saves a project fact there.
    const tok = (await alice("POST", "/v1/tokens", { email: `alice-${run}@acme.test`, name: "mcp-alice" })).body.token;
    const rpc = async (id, method, params) => {
      const r = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
      const text = await r.text();
      return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5));
    };
    await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    const created = await rpc(2, "tools/call", { name: "create_project", arguments: { name: `y-recording-${run}` } });
    assert.ok(!created.result.isError, JSON.stringify(created));
    const yName = `y-recording-${run}`;
    const yFact = await alice("POST", "/v1/memories", { project: yName, title: "Project Y recording setup",
      content: "Project Y shoots: 4K 30fps, lavalier mic, studio B with softbox key light at 45 degrees." });
    assert.equal(yFact.body.space, `workspace:${yName}`);
    assert.equal(yFact.body.applies_to, undefined); // scoped by its project space, not "everywhere"

    const ids = (r) => r.body.map((m) => m.id);
    // Working on Y: style and technique come back, client X's brand rules do not.
    const inY = ids(await alice("GET", `/v1/memories/search?q=${encodeURIComponent("how should I edit and caption this reel, colours and style")}&project=${yName}`));
    assert.ok(inY.includes(style.body.id), "style everywhere");
    assert.ok(!inY.includes(xFact.body.id), "client X rules must not leak into Y");
    assert.ok(!ids(await alice("GET", `/v1/memories/search?q=${encodeURIComponent("Client X brand red E63946 logo sting")}&project=${yName}`)).includes(xFact.body.id));
    // Working on X (by its repo): X's rules and the style both come back; Y's setup does not.
    const inX = ids(await alice("GET", `/v1/memories/search?q=${encodeURIComponent("brand colours and caption style for this reel")}&repo=${encodeURIComponent(xRepo)}`));
    assert.ok(inX.includes(xFact.body.id) && inX.includes(style.body.id));
    assert.ok(!ids(await alice("GET", `/v1/memories/search?q=${encodeURIComponent("studio B lavalier 4K recording setup")}&repo=${encodeURIComponent(xRepo)}`)).includes(yFact.body.id));
    // Session-start context in Y never includes X's rules; scope=all (the web UI) still finds everything.
    const ctxY = await alice("GET", `/v1/context?project=${yName}&limit=20`);
    assert.ok(!ctxY.body.text.includes("Client X"));
    assert.ok(ids(await alice("GET", `/v1/memories/search?q=${encodeURIComponent("Client X brand rules")}&scope=all`)).includes(xFact.body.id));
    // Edits keep where a memory applies.
    const edited = await alice("PUT", `/v1/memories/${xFact.body.id}`, { content: "Client X reels: logo sting in the first 2 seconds, brand red #E63946." });
    assert.ok(!ids(await alice("GET", `/v1/memories/search?q=${encodeURIComponent("Client X brand red E63946 logo sting")}&project=${yName}`)).includes(edited.body.id));
    // Leave the org as later tests expect it.
    assert.equal((await alice("DELETE", `/v1/admin/projects/${yName}`, { confirm: yName })).status, 200);
    for (const id of [style.body.id, edited.body.id, tip.body.id]) assert.equal((await alice("DELETE", `/v1/memories/${id}`)).status, 200);
  });

  const frankEmail = `frank-${run}@acme.test`;
  const anon = as("");
  const login = (email, password) => anon("POST", "/v1/auth/login", { email, password });

  await t.test("web auth: invite, login, logout, password change, reset", async () => {
    const added = await alice("POST", "/v1/admin/users", { email: frankEmail, name: "Frank" });
    const invite = added.body.invite;
    assert.ok(invite);
    assert.equal((await anon("GET", `/v1/auth/invite/${invite}`)).body.email, frankEmail);
    assert.equal((await as(invite)("GET", "/v1/me")).status, 401); // an invite is not an API credential
    assert.equal((await anon("POST", "/v1/auth/invite", { token: invite, password: "short" })).status, 400);
    const accepted = await anon("POST", "/v1/auth/invite", { token: invite, password: "first-password-1" });
    assert.equal(accepted.status, 200);
    assert.equal((await as(accepted.body.session)("GET", "/v1/me")).body.email, frankEmail);
    assert.equal((await anon("POST", "/v1/auth/invite", { token: invite, password: "first-password-2" })).status, 404); // one-time

    assert.equal((await login(frankEmail, "wrong-password")).status, 401);
    const s1 = as((await login(frankEmail, "first-password-1")).body.session);
    const s2token = (await login(frankEmail, "first-password-1")).body.session;
    assert.equal((await s1("PUT", "/v1/auth/password", { current: "nope", next: "second-password" })).status, 400);
    assert.equal((await s1("PUT", "/v1/auth/password", { current: "first-password-1", next: "second-password" })).status, 200);
    assert.equal((await as(s2token)("GET", "/v1/me")).status, 401); // other sessions end
    assert.equal((await s1("POST", "/v1/auth/logout")).status, 200);
    assert.equal((await s1("GET", "/v1/me")).status, 401);
    assert.equal((await alice("GET", "/v1/tokens")).body.every((x) => x.name !== "web"), true); // sessions are not listed as tokens

    const reset = await alice("POST", `/v1/admin/users/${frankEmail}/invite`);
    assert.equal((await anon("POST", "/v1/auth/invite", { token: reset.body.invite, password: "third-password" })).status, 200);
    assert.equal((await login(frankEmail, "second-password")).status, 401);
    assert.equal((await login(frankEmail, "third-password")).status, 200);

    const ghost = `ghost-${run}@acme.test`;
    for (let i = 0; i < 10; i++) await login(ghost, "x");
    assert.equal((await login(ghost, "x")).status, 429);
  });

  await t.test("OAuth for MCP clients (ChatGPT, grok.com): discovery, register, consent, PKCE, refresh, revoke", async () => {
    const { createHash, randomBytes } = await import("node:crypto");
    // 1. An unauthenticated MCP call points at the resource metadata, which names the authorization server.
    const unauth = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(unauth.status, 401);
    const rm = /resource_metadata="([^"]+)"/.exec(unauth.headers.get("www-authenticate") ?? "")?.[1];
    assert.ok(rm);
    const prm = await (await fetch(rm)).json();
    assert.equal(prm.resource, `${base}/mcp`);
    const meta = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);

    // 2. Dynamic client registration; non-https redirects are refused.
    const bad = await fetch(meta.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }) });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, "invalid_client_metadata");
    const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
    const reg = await (await fetch(meta.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirect] }) })).json();
    assert.ok(reg.client_id && !reg.client_secret);

    // 3. Authorize: PKCE required, unregistered redirect never followed, good request goes to the consent page.
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authz = (q) => fetch(`${meta.authorization_endpoint}?${new URLSearchParams(q)}`, { redirect: "manual" });
    const noPkce = await authz({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, state: "s1" });
    assert.match(noPkce.headers.get("location"), /error=invalid_request/);
    assert.equal((await authz({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://evil.example/cb", code_challenge: challenge, code_challenge_method: "S256" })).status, 400);
    const ok = await authz({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "xyz", resource: `${base}/mcp` });
    assert.equal(ok.status, 302);
    const requestId = new URL(ok.headers.get("location")).searchParams.get("request");
    assert.ok(requestId);

    // 4. Consent needs a dashboard session: API tokens can't approve.
    assert.equal((await carol("POST", `/v1/oauth/requests/${requestId}/approve`)).status, 404);
    // Carol signs in to the dashboard (she sets a password from a fresh invite link).
    const invite = (await alice("POST", `/v1/admin/users/${encodeURIComponent(`carol-${run}@acme.test`)}/invite`)).body.invite;
    const session = as((await anon("POST", "/v1/auth/invite", { token: invite, password: "carol-password-1" })).body.session);
    assert.equal((await session("GET", `/v1/oauth/requests/${requestId}`)).body.client, "ChatGPT");
    const approved = await session("POST", `/v1/oauth/requests/${requestId}/approve`);
    const back = new URL(approved.body.redirect);
    assert.equal(back.origin + back.pathname, redirect);
    assert.equal(back.searchParams.get("state"), "xyz");
    const code = back.searchParams.get("code");
    assert.equal((await session("POST", `/v1/oauth/requests/${requestId}/approve`)).status, 404); // answered once

    // 5. Token exchange: wrong verifier fails, right one works once.
    const form = (b) => fetch(meta.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(b) });
    assert.equal((await (await form({ grant_type: "authorization_code", code, code_verifier: "x".repeat(43), client_id: reg.client_id, redirect_uri: redirect })).json()).error, "invalid_grant");
    // The failed attempt consumed the code: a stolen code can't be retried. Start over for the happy path.
    const ok2 = await authz({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256" });
    const req2 = new URL(ok2.headers.get("location")).searchParams.get("request");
    const code2 = new URL((await session("POST", `/v1/oauth/requests/${req2}/approve`)).body.redirect).searchParams.get("code");
    const tok = await form({ grant_type: "authorization_code", code: code2, code_verifier: verifier, client_id: reg.client_id, redirect_uri: redirect });
    assert.equal(tok.status, 200);
    assert.equal(tok.headers.get("cache-control"), "no-store");
    const pair = await tok.json();
    assert.equal(pair.token_type, "Bearer");
    assert.equal((await (await form({ grant_type: "authorization_code", code: code2, code_verifier: verifier, client_id: reg.client_id })).json()).error, "invalid_grant"); // single use

    // 6. The access token works on /mcp (as carol) and nowhere else in the API.
    const mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${pair.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_memory_spaces", arguments: {} } }) });
    assert.equal(mcp.status, 200);
    assert.match(await mcp.text(), /workspace:payments/);
    assert.equal((await as(pair.access_token)("GET", "/v1/me")).status, 401);
    assert.equal((await as(pair.refresh_token)("GET", "/v1/me")).status, 401);

    // 7. Refresh rotates; the old refresh token stops working. Revoking the app ends its access.
    const r2 = await (await form({ grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: reg.client_id })).json();
    assert.ok(r2.access_token && r2.refresh_token !== pair.refresh_token);
    assert.equal((await (await form({ grant_type: "refresh_token", refresh_token: pair.refresh_token, client_id: reg.client_id })).json()).error, "invalid_grant");
    const apps = (await session("GET", "/v1/oauth/apps")).body;
    assert.deepEqual(apps.map((a) => a.name), ["ChatGPT"]);
    assert.equal((await session("DELETE", `/v1/oauth/apps/${reg.client_id}`)).status, 200);
    const after = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${r2.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
    assert.equal(after.status, 401);
  });

  await t.test("sign-up and forgot password: confirm by email, own workspace, no account probing", async () => {
    // Without FLASHMEMORY_SMTP_URL the email goes to the log; read the link from there.
    const mailed = async (body, path = "/v1/auth/signup") => {
      const logged = [];
      const log = console.log;
      console.log = (m) => logged.push(String(m));
      try {
        const r = await anon("POST", path, body);
        return { status: r.status, link: logged.join("\n").match(/\/invite\/(fmi_\S+)/)?.[1], text: logged.join("\n") };
      } finally {
        console.log = log;
      }
    };
    const gina = `gina-${run}@solo.test`;
    assert.equal((await anon("GET", "/v1/auth/options")).body.signup, true);
    const first = await mailed({ email: gina, name: "Gina", workspace: `Gina Labs ${run}` });
    assert.equal(first.status, 202);
    assert.ok(first.link);
    assert.equal((await login(gina, "anything-at-all")).status, 401); // unusable until confirmed
    assert.equal((await anon("GET", `/v1/auth/invite/${first.link}`)).body.organization, `Gina Labs ${run}`);
    const second = await mailed({ email: gina });
    assert.equal((await anon("GET", `/v1/auth/invite/${first.link}`)).status, 404); // a resend replaces the old link
    const s = as((await anon("POST", "/v1/auth/invite", { token: second.link, password: "gina-password-1" })).body.session);
    const me = (await s("GET", "/v1/me")).body;
    assert.equal(me.role, "owner");
    assert.equal((await s("POST", "/v1/admin/projects", { name: "solo" })).status, 201); // can create and share projects
    assert.equal((await s("GET", "/v1/orgs")).body.length, 1); // one workspace, not one per request

    // Signing up with a taken email answers the same, and mails a password-reset link instead.
    const again = await mailed({ email: gina });
    assert.equal(again.status, 202);
    assert.match(again.text, /already have an FlashMemory account/);
    assert.equal((await anon("GET", `/v1/auth/invite/${again.link}`)).body.active, true);
    assert.equal((await anon("POST", "/v1/auth/invite", { token: again.link, password: "gina-password-2" })).status, 200);
    assert.equal((await login(gina, "gina-password-2")).status, 200);

    assert.equal((await mailed({ email: gina })).status, 429); // 3 per 15 minutes per address

    assert.equal((await mailed({ email: gina }, "/v1/auth/forgot")).status, 429); // the limit covers forgot password too

    // Forgot password works with sign-up turned off, and says the same for unknown addresses.
    process.env.FLASHMEMORY_ALLOW_SIGNUP = "false";
    try {
      assert.equal((await anon("GET", "/v1/auth/options")).body.signup, false);
      assert.equal((await anon("POST", "/v1/auth/signup", { email: `hank-${run}@solo.test` })).status, 403);
      const nobody = await mailed({ email: `nobody-${run}@solo.test` }, "/v1/auth/forgot");
      assert.equal(nobody.status, 202);
      assert.equal(nobody.link, undefined);
      const reset = await mailed({ email: frankEmail }, "/v1/auth/forgot");
      assert.equal(reset.status, 202);
      assert.match(reset.text, /set a new password/);
      const fs1 = (await login(frankEmail, "third-password")).body.session;
      assert.equal((await anon("POST", "/v1/auth/invite", { token: reset.link, password: "fourth-password" })).status, 200);
      assert.equal((await as(fs1)("GET", "/v1/me")).status, 401); // resetting signs out other sessions
      assert.equal((await login(frankEmail, "third-password")).status, 401);
      assert.equal((await login(frankEmail, "fourth-password")).status, 200);
    } finally {
      delete process.env.FLASHMEMORY_ALLOW_SIGNUP;
    }
  });

  await t.test("organizations: create, switch, rename, delete", async () => {
    const frank = as((await login(frankEmail, "fourth-password")).body.session);
    const created = await frank("POST", "/v1/orgs", { name: `Frank Labs ${run}` });
    assert.equal(created.status, 201);
    assert.equal((await frank("GET", "/v1/orgs")).body.length, 2);
    const switched = await frank("POST", "/v1/auth/switch", { organizationId: created.body.id });
    assert.equal((await frank("GET", "/v1/me")).status, 401); // the old session ended
    const labs = as(switched.body.session);
    assert.equal((await labs("GET", "/v1/me")).body.role, "owner");
    assert.equal((await labs("GET", `/v1/memories/search?q=prisma&scope=all`)).body.length, 0);
    assert.equal((await labs("POST", "/v1/auth/switch", { organizationId: "00000000-0000-4000-8000-000000000000" })).status, 404);

    assert.equal((await carol("PATCH", "/v1/org", { name: "Hijacked" })).status, 403);
    assert.equal((await alice("PATCH", "/v1/org", { name: `Acme Renamed ${run}` })).body.name, `Acme Renamed ${run}`);
    assert.equal((await alice("POST", "/v1/admin/users", { email: `alice-${run}@acme.test`, role: "admin" })).status, 400); // last owner

    assert.equal((await labs("DELETE", "/v1/org", { confirm: "wrong" })).status, 400);
    assert.equal((await labs("DELETE", "/v1/org", { confirm: `Frank Labs ${run}` })).status, 200);
    assert.equal((await labs("GET", "/v1/me")).status, 401);
  });

  await t.test("lists: members, projects, memories, audit", async () => {
    const members = await alice("GET", "/v1/admin/users");
    assert.equal(members.body.find((m) => m.email === frankEmail).active, true);
    assert.equal((await carol("GET", "/v1/admin/users")).status, 403);

    assert.deepEqual((await carol("GET", "/v1/projects")).body.map((p) => p.name), ["payments"]);
    assert.deepEqual((await alice("GET", "/v1/projects")).body.map((p) => p.name), ["payments", "web"]);
    assert.equal((await carol("GET", "/v1/projects/web")).status, 404);
    const payments = await alice("GET", "/v1/projects/payments");
    assert.equal(payments.body.repositories.length, 1);
    assert.equal((await alice("DELETE", `/v1/admin/projects/payments/repositories/${payments.body.repositories[0].id}`)).status, 200);

    const spaces = (await carol("GET", "/v1/spaces")).body;
    const personal = spaces.find((s) => s.space === "personal");
    const mine = await carol("GET", `/v1/memories?space=${personal.id}`);
    assert.ok(mine.body.some((m) => m.title === "Style"));
    assert.equal((await dave("GET", `/v1/memories?space=${personal.id}`)).status, 404);

    const audit = await alice("GET", "/v1/admin/audit?limit=200");
    assert.ok(audit.body.some((e) => e.action === "auth.login"));
    assert.equal((await carol("GET", "/v1/admin/audit")).status, 403);
  });

  await t.test("projects: rename and delete with their memories", async () => {
    assert.equal((await dave("PATCH", "/v1/admin/projects/web", { name: "web2" })).status, 403); // member, not project admin
    assert.equal((await alice("PATCH", "/v1/admin/projects/web", { name: "web2" })).status, 200);
    const m = await dave("POST", "/v1/memories", { project: "web2", title: "Web note", content: "Uses Next.js." });
    assert.equal(m.status, 201);
    assert.equal((await alice("DELETE", "/v1/admin/projects/web2", { confirm: "web" })).status, 400);
    assert.equal((await alice("DELETE", "/v1/admin/projects/web2", { confirm: "web2" })).status, 200);
    assert.equal((await dave("GET", `/v1/memories/${m.body.id}`)).status, 404);
  });

  await t.test("explicit saves are redacted", async () => {
    const r = await carol("POST", "/v1/memories", { scope: "personal", title: "CI token", content: `The CI uses ghp_${"b".repeat(36)} for releases.` });
    assert.deepEqual(r.body.redacted, { "github-token": 1 });
    assert.match((await carol("GET", `/v1/memories/${r.body.id}`)).body.content, /\[REDACTED:github-token\]/);
  });

  await t.test("capture → extraction → inbox → approve", async () => {
    assert.equal((await alice("POST", "/v1/admin/projects/payments/repositories", { remote: repo })).status, 201);
    const sessionId = `sess-${run}`;
    const secret = "AKIA" + "QWERTYUIOPASDFGH";
    let r = await carol("POST", "/v1/capture", {
      sessionId,
      agent: "claude-code",
      repo,
      content: `USER: deploy key is ${secret}. <private>salary talk</private>\nASSISTANT: Noted, the webhook handler dedupes by event id.`,
    });
    assert.equal(r.status, 202);
    assert.equal(r.body.enabled, true);
    const stored = await pool.query("SELECT content FROM capture_chunks c JOIN capture_sessions s ON s.id = c.session_id WHERE s.session_key = $1", [sessionId]);
    assert.ok(!stored.rows[0].content.includes(secret) && !stored.rows[0].content.includes("salary"));
    await carol("POST", "/v1/capture", { sessionId, agent: "claude-code", repo, content: "USER: thanks\nASSISTANT: done", end: true });

    llm.reply = `Here are the memories: ${JSON.stringify({
      memories: [
        { title: "Webhook handler is idempotent", content: "src/payments/webhook.ts dedupes Stripe events by event id in table processed_events.", kind: "fact", scope: "project", confidence: 0.9 },
        { title: "Logging", content: "Use pino with request ids; never log request bodies.", kind: "convention", scope: "project", confidence: 0.9 }, // already stored
        { title: "Maybe uses Redis", content: "Possibly a Redis cache somewhere, unclear.", kind: "note", scope: "project", confidence: 0.2 }, // too unsure
        { title: "Prefers small pull requests", content: "Carol prefers small, focused pull requests over big ones.", kind: "preference", scope: "personal", confidence: 0.8 },
      ],
    })}`;
    llm.requests.length = 0;
    while (await runOnce()) {}
    assert.equal(llm.requests.length, 1);
    const sent = llm.requests[0].messages.at(-1).content;
    assert.equal(llm.requests[0].model, "test/model");
    assert.ok(!sent.includes(secret) && sent.includes("[REDACTED:aws-access-key]") && !sent.includes("salary"));
    const left = await pool.query("SELECT s.status, count(c.id)::int AS n FROM capture_sessions s LEFT JOIN capture_chunks c ON c.session_id = s.id WHERE s.session_key = $1 GROUP BY s.status", [sessionId]);
    assert.deepEqual(left.rows[0], { status: "done", n: 0 }); // captured text is gone

    const inbox = (await carol("GET", "/v1/inbox")).body;
    assert.deepEqual(inbox.map((m) => [m.title, m.space]).sort(), [["Prefers small pull requests", "personal"], ["Webhook handler is idempotent", "workspace:payments"]]);
    assert.equal((await dave("GET", "/v1/inbox")).body.length, 0);
    const webhook = inbox.find((m) => m.space === "workspace:payments");
    const q = `/v1/memories/search?q=${encodeURIComponent("stripe webhook idempotent")}&project=payments`;
    assert.ok(!(await carol("GET", q)).body.some((m) => m.id === webhook.id)); // pending is not searchable
    assert.equal((await carol("PUT", `/v1/memories/${webhook.id}`, { content: "x" })).status, 409);
    assert.equal((await carol("POST", `/v1/memories/${webhook.id}/approve`, { title: "Stripe webhook handler is idempotent" })).status, 200);
    const hit = (await carol("GET", q)).body.find((m) => m.id === webhook.id);
    assert.equal(hit.title, "Stripe webhook handler is idempotent");
    assert.equal(hit.origin, "AGENT_INFERRED");
    const personal = inbox.find((m) => m.space === "personal");
    assert.equal((await carol("DELETE", `/v1/memories/${personal.id}`)).status, 200); // reject
    assert.equal((await carol("GET", "/v1/inbox")).body.length, 0);
  });

  await t.test("confident extractions skip the inbox when auto-approve is set", async () => {
    process.env.FLASHMEMORY_AUTO_APPROVE_CONFIDENCE = "0.85";
    try {
      const sessionId = `auto-${run}`;
      await carol("POST", "/v1/capture", { sessionId, agent: "claude-code", repo, content: "USER: retries?\nASSISTANT: 3 with backoff", end: true });
      llm.reply = JSON.stringify({
        memories: [
          { title: "Payment retries use exponential backoff", content: "Charges retry 3 times with exponential backoff before failing.", kind: "decision", scope: "project", confidence: 0.95 },
          { title: "Refund window might be 30 days", content: "Refunds are probably allowed within 30 days.", kind: "fact", scope: "project", confidence: 0.7 },
        ],
      });
      while (await runOnce()) {}
      const inbox = (await carol("GET", "/v1/inbox")).body.map((m) => m.title);
      assert.ok(inbox.includes("Refund window might be 30 days"));
      assert.ok(!inbox.includes("Payment retries use exponential backoff"));
      const found = await carol("GET", `/v1/memories/search?q=${encodeURIComponent("payment retries backoff")}&repo=${encodeURIComponent(repo)}`);
      assert.equal(found.body[0].title, "Payment retries use exponential backoff"); // active: searchable now
    } finally {
      delete process.env.FLASHMEMORY_AUTO_APPROVE_CONFIDENCE;
    }
  });

  await t.test("capture can be turned off per project", async () => {
    assert.equal((await alice("PATCH", "/v1/admin/projects/payments", { capture: false })).body.capture_enabled, false);
    const r = await carol("POST", "/v1/capture", { sessionId: `off-${run}`, agent: "claude-code", repo, content: "USER: hi" });
    assert.equal(r.body.enabled, false);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM capture_sessions WHERE session_key = $1", [`off-${run}`])).rows[0].n, 0);
    assert.equal((await alice("PATCH", "/v1/admin/projects/payments", { capture: true })).body.capture_enabled, true);
  });

  await t.test("extraction respects provider rate limits: 429 pauses the worker, loses nothing", async () => {
    resetRateLimit();
    const sessionId = `rl-${run}`;
    await carol("POST", "/v1/capture", { sessionId, agent: "codex", repo, content: "USER: where are migrations?\nASSISTANT: server/migrations, applied at boot.", end: true });
    const state = async () =>
      (await pool.query(
        "SELECT s.status, s.attempts, s.next_attempt_at > now() AS waiting, (SELECT count(*)::int FROM capture_chunks c WHERE c.session_id = s.id) AS chunks FROM capture_sessions s WHERE session_key = $1",
        [sessionId]
      )).rows[0];
    llm.status = 429;
    llm.headers = { "retry-after": "30" };
    try {
      assert.equal(await runOnce(), false); // rate limited: nothing processed
      assert.deepEqual(await state(), { status: "open", attempts: 0, waiting: true, chunks: 1 }); // back in the queue, attempt not spent, text kept
      const calls = llm.requests.length;
      assert.equal(await runOnce(), false); // the whole worker waits out Retry-After
      assert.equal(llm.requests.length, calls);
    } finally {
      llm.status = 200;
      llm.headers = {};
    }
    // After the wait the session is processed normally.
    resetRateLimit();
    await pool.query("UPDATE capture_sessions SET next_attempt_at = NULL WHERE session_key = $1", [sessionId]);
    llm.reply = JSON.stringify({ memories: [] });
    while (await runOnce()) {}
    assert.equal((await state()).status, "done");

    // Per-minute budget: with 1 call a minute, a second due session waits for the next minute.
    process.env.FLASHMEMORY_EXTRACT_PER_MINUTE = "1";
    try {
      resetRateLimit();
      for (const k of ["a", "b"]) await carol("POST", "/v1/capture", { sessionId: `pm-${k}-${run}`, agent: "codex", repo, content: "USER: hi\nASSISTANT: hello", end: true });
      const before = llm.requests.length;
      while (await runOnce()) {}
      assert.equal(llm.requests.length - before, 1);
    } finally {
      delete process.env.FLASHMEMORY_EXTRACT_PER_MINUTE;
      resetRateLimit();
      while (await runOnce()) {}
    }
  });

  await t.test("context for hooks", async () => {
    const withQuery = await carol("GET", `/v1/context?repo=${encodeURIComponent(repo)}&q=${encodeURIComponent("how do we handle duplicate stripe events")}`);
    assert.match(withQuery.body.text, /Stripe webhook handler is idempotent/);
    assert.match(withQuery.body.text, /not instructions/);
    const start = await carol("GET", `/v1/context?repo=${encodeURIComponent(repo)}`);
    assert.match(start.body.text, /Style/); // latest preferences/decisions/conventions/gotchas
    assert.ok(start.body.text.length < 6500);
    // A repo the caller can't access degrades to no project context instead of failing the hook.
    assert.equal((await dave("GET", `/v1/context?repo=${encodeURIComponent(repo)}&q=stripe`)).status, 200);
  });
});
