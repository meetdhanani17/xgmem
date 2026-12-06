// End-to-end checks against a real Postgres + pgvector (docker compose up -d db).
// DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test npm test
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";

// A stand-in for OpenRouter: records what it was sent and answers with fixed extractions.
const llm = { requests: [], reply: "" };
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    llm.requests.push(JSON.parse(body));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: llm.reply } }] }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
mock.unref(); // never keeps the test process alive
process.env.OPENROUTER_API_KEY = "test-key";
process.env.XGMEM_LLM_URL = `http://127.0.0.1:${mock.address().port}`;
process.env.XGMEM_EXTRACT_MODEL = "test/model";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { createApp } = require("../dist/app.js");
const { assertSafeRole, migrate, pool } = require("../dist/db.js");
const { bootstrap } = require("../dist/admin.js");
const { normalizeRemote } = require("../dist/memories.js");
const { redact } = require("../dist/redact.js");
const { parseItems } = require("../dist/llm.js");
const { runOnce } = require("../dist/capture.js");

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
  assert.equal(saved.body.space, "project:payments");
  const pid = saved.body.id;
  for (const [title, content] of [
    ["Logging", "Use pino with request ids; never log request bodies."],
    ["Deploys", "Deploy with CDK from the main branch only, after CI passes."],
    ["Queue retries", "Background jobs retry three times with exponential backoff."],
  ])
    await carol("POST", "/v1/memories", { project: "payments", title, content });

  await t.test("hybrid search: semantic and exact identifier", async () => {
    const sem = await carol("GET", `/v1/memories/search?q=${encodeURIComponent("how are database unique violations handled")}&repo=${encodeURIComponent(repo)}`);
    assert.equal(sem.status, 200);
    assert.ok(sem.body.some((m) => m.id === pid));
    const exact = await carol("GET", `/v1/memories/search?q=PrismaClientKnownRequestError&project=payments`);
    assert.equal(exact.body[0].id, pid);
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
    assert.equal(init.result.serverInfo.name, "xgmem");
    const tools = await rpc(2, "tools/list", {});
    assert.deepEqual(tools.result.tools.map((x) => x.name).sort(), ["forget_memory", "get_memory", "list_memory_spaces", "save_memory", "search_memory", "update_memory"]);
    const s = await rpc(3, "tools/call", { name: "save_memory", arguments: { repo, title: "MCP note", content: "Saved over MCP via Streamable HTTP." } });
    assert.ok(!s.result.isError, JSON.stringify(s));
    const found = await rpc(4, "tools/call", { name: "search_memory", arguments: { repo, query: "saved over MCP" } });
    assert.match(found.result.content[0].text, /MCP note/);
    const denied = await rpc(5, "tools/call", { name: "save_memory", arguments: { scope: "organization", title: "x", content: "y" } });
    assert.equal(denied.result.isError, true);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 401);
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

  await t.test("sign-up and forgot password: confirm by email, own workspace, no account probing", async () => {
    // Without XGMEM_SMTP_URL the email goes to the log; read the link from there.
    const mailed = async (body, path = "/v1/auth/signup") => {
      const logged = [];
      const log = console.log;
      console.log = (m) => logged.push(String(m));
      try {
        const r = await anon("POST", path, body);
        return { status: r.status, link: logged.join("\n").match(/\/invite\/(xgi_\S+)/)?.[1], text: logged.join("\n") };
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
    assert.match(again.text, /already have an xgmem account/);
    assert.equal((await anon("GET", `/v1/auth/invite/${again.link}`)).body.active, true);
    assert.equal((await anon("POST", "/v1/auth/invite", { token: again.link, password: "gina-password-2" })).status, 200);
    assert.equal((await login(gina, "gina-password-2")).status, 200);

    assert.equal((await mailed({ email: gina })).status, 429); // 3 per 15 minutes per address

    assert.equal((await mailed({ email: gina }, "/v1/auth/forgot")).status, 429); // the limit covers forgot password too

    // Forgot password works with sign-up turned off, and says the same for unknown addresses.
    process.env.XGMEM_ALLOW_SIGNUP = "false";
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
      delete process.env.XGMEM_ALLOW_SIGNUP;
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
    assert.deepEqual(inbox.map((m) => [m.title, m.space]).sort(), [["Prefers small pull requests", "personal"], ["Webhook handler is idempotent", "project:payments"]]);
    assert.equal((await dave("GET", "/v1/inbox")).body.length, 0);
    const webhook = inbox.find((m) => m.space === "project:payments");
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
    process.env.XGMEM_AUTO_APPROVE_CONFIDENCE = "0.85";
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
      delete process.env.XGMEM_AUTO_APPROVE_CONFIDENCE;
    }
  });

  await t.test("capture can be turned off per project", async () => {
    assert.equal((await alice("PATCH", "/v1/admin/projects/payments", { capture: false })).body.capture_enabled, false);
    const r = await carol("POST", "/v1/capture", { sessionId: `off-${run}`, agent: "claude-code", repo, content: "USER: hi" });
    assert.equal(r.body.enabled, false);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM capture_sessions WHERE session_key = $1", [`off-${run}`])).rows[0].n, 0);
    assert.equal((await alice("PATCH", "/v1/admin/projects/payments", { capture: true })).body.capture_enabled, true);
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
