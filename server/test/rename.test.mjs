// The rename from xgmem to FlashMemory keeps old setups working: XGMEM_* settings, xg… tokens and the
// x-xgmem-agent header still work, while new tokens and names use FlashMemory.
// Needs Postgres for the token and header checks: DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test npm test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);

test("old XGMEM_* setting names still work, and new names reach the engine's XGMEM_KG_*", () => {
  const out = execFileSync(
    process.execPath,
    ["-e", 'require("./dist/env.js"); console.log(JSON.stringify([process.env.FLASHMEMORY_MIN_SIMILARITY, process.env.XGMEM_KG_FACT_MATCH, process.env.FLASHMEMORY_PORT]))'],
    { env: { PATH: process.env.PATH, XGMEM_MIN_SIMILARITY: "0.61", FLASHMEMORY_KG_FACT_MATCH: "0.8", FLASHMEMORY_PORT: "4000", XGMEM_PORT: "3000" }, cwd: new URL("..", import.meta.url) }
  ).toString();
  // Old name copied to the new one; new copied to the old one the engine reads; the new name wins when both are set.
  assert.deepEqual(JSON.parse(out), ["0.61", "0.8", "4000"]);
});

test("tokens and the agent header", { skip: !process.env.DATABASE_URL && "DATABASE_URL not set" }, async (t) => {
  require("reflect-metadata");
  const { createApp } = require("../dist/app.js");
  const { assertSafeRole, migrate, pool } = require("../dist/db.js");
  const { bootstrap, hash } = require("../dist/admin.js");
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
  const run = Date.now().toString(36);
  const { token, orgId } = await bootstrap(`Rename ${run}`, `owner-${run}@rename.test`);
  assert.match(token, /^fmm_/, "new API tokens use the FlashMemory prefix");

  // A token issued before the rename (xgm_…): stored the same way (by hash), so it still authenticates.
  const legacy = `xgm_${randomBytes(32).toString("base64url")}`;
  const owner = (await pool.query("SELECT user_id FROM organization_members WHERE organization_id = $1", [orgId])).rows[0].user_id;
  await pool.query("INSERT INTO api_tokens (organization_id, user_id, token_hash, name, kind) VALUES ($1, $2, $3, 'legacy', 'api')", [orgId, owner, hash(legacy)]);
  const me = await fetch(`${base}/v1/me`, { headers: { authorization: `Bearer ${legacy}` } });
  assert.equal(me.status, 200);

  // MCP: the agent named by either header is recorded on saved memories.
  const save = (header, agent, title) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", [header]: agent },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "save_memory", arguments: { title, content: `Saved through MCP by ${agent}.` } } }),
    }).then((r) => r.text());
  await save("x-flashmemory-agent", "new-plugin", `New header ${run}`);
  await save("x-xgmem-agent", "old-plugin", `Old header ${run}`);
  const api = (path) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.json());
  const mine = (await api("/v1/memories?limit=100")).filter((m) => m.title.endsWith(` header ${run}`)).sort((x, y) => x.title.localeCompare(y.title));
  const agents = await Promise.all(mine.map(async (m) => (await api(`/v1/memories/${m.id}`)).source_agent));
  assert.deepEqual(agents, ["new-plugin", "old-plugin"]); // "New header…", "Old header…"

  // The secret scrubber recognises both prefixes.
  const { redact } = require("../dist/redact.js");
  assert.ok(!redact(`a ${token} b ${legacy}`).text.includes(token.slice(4, 20)));
  assert.ok(!redact(`a ${legacy}`).text.includes(legacy.slice(4, 20)));
});
