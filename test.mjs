// End-to-end check: spawns the built server over stdio like a real MCP client would.
// Uses a temp FLASHMEMORY_HOME; the embedding model is reused from ~/.xgmem/models.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const Database = Number(process.versions.node.split(".")[0]) >= 24
  ? (await import("node:sqlite")).DatabaseSync
  : (await import("better-sqlite3-v11")).default;

const home = fs.mkdtempSync(path.join(os.tmpdir(), "flashmemory-home-"));
const proj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "flashmemory-proj-")));

// A git repo inside a plain (non-git) parent folder, with one commit so it has a root commit.
const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "flashmemory-parent-")));
const repo = path.join(parent, "repo");
fs.mkdirSync(repo);
const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, stdio: "ignore" });
git("init", "-q");
git("commit", "-q", "--allow-empty", "-m", "init");

// Old database (no `root` column, project keyed by path) with one memory, to check it gets adopted. It is
// named xgmem.db, from before the rename to FlashMemory: an existing one keeps being used.
const old = new Database(path.join(home, "xgmem.db"));
old.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL, UNIQUE (project, title));
  CREATE VIRTUAL TABLE memories_fts USING fts5(title, content, tags);
  INSERT INTO memories VALUES (1, '${repo.replace(/'/g, "''")}', 'Legacy', 'Deploys run through zebracorn.', '', '{}', '2025-01-01');
  INSERT INTO memories_fts (rowid, title, content, tags) VALUES (1, 'Legacy', 'Deploys run through zebracorn.', '');`);
old.close();
const client = new Client({ name: "flashmemory-test", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: { ...process.env, FLASHMEMORY_HOME: home },
    stderr: "ignore",
  })
);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  assert(!r.isError, r.content[0].text);
  return r.content[0].text;
};
const digest = () => fs.readFileSync(path.join(proj, "flashmemory.md"), "utf8");

await call("remember", {
  projectPath: proj,
  title: "Auth flow",
  content: "Login uses JWT access tokens; refresh tokens are kept in Redis.",
  tags: ["auth"],
});
await call("remember", {
  projectPath: proj,
  title: "Billing",
  content: "Payments go through Stripe webhooks handled in src/billing.",
});
await call("remember", { title: "Team style", content: "Prefer small pull requests." });

// Semantic match with no shared keywords.
assert.match(await call("recall", { projectPath: proj, query: "how do users sign in?", limit: 1 }), /Auth flow/);
// Keyword match.
assert.match(await call("recall", { projectPath: proj, query: "stripe", limit: 1 }), /Billing/);
// Project recall includes global memories.
assert.match(await call("recall", { projectPath: proj, query: "pull request size", limit: 1 }), /Team style/);

// Best match in full; weaker matches as one-liners whose ids fetch the full text.
const r = await call("recall", { projectPath: proj, query: "how do users sign in?" });
assert.match(r, /^## #\d+ Auth flow[\s\S]*kept in Redis/);
const weak = r.match(/recall with ids \[([\d, ]+)\]/);
assert(weak, `expected one-line weaker matches:\n${r}`);
const weakId = Number(weak[1].split(",")[0]);
assert.match(await call("recall", { ids: [weakId] }), new RegExp(`^## #${weakId} `));

// Same title replaces instead of duplicating.
await call("remember", { projectPath: proj, title: "Billing", content: "Payments moved to Paddle." });
assert.equal(digest().match(/Billing/g).length, 1);
assert.match(await call("recall", { projectPath: proj, query: "payments provider", limit: 1 }), /Paddle/);
assert.match(fs.readFileSync(path.join(home, "flashmemory.md"), "utf8"), /Team style/);

// Long text: a fact far past the 512-token window is still found by meaning.
await call("remember", {
  projectPath: proj,
  title: "Misc notes",
  content: "The office plant needs water on Mondays. ".repeat(150) + "Nightly background jobs are scheduled from jobs/cron.ts.",
});
assert.match(await call("recall", { projectPath: proj, query: "which file runs periodic tasks", limit: 1 }), /Misc notes/);

// Token-dense text (~0.9 tokens/char): 1200 chars overflow 512 tokens. With fixed 1200-char chunks
// every 1000 chars, chars ~550-1000 were truncated away from every vector; the fact sits there.
const rows = Array.from({ length: 120 }, (_, i) => `{"id":${i},"ok":!0,"v":[${i % 7},${i % 3}]}`).join(",");
await call("remember", {
  projectPath: proj,
  title: "Upload pipeline",
  content: rows.slice(0, 700) + " Uploaded avatars are resized to 256px by the image worker. " + rows.slice(700),
});
assert.match(await call("recall", { projectPath: proj, query: "where do profile pictures get shrunk", limit: 1 }), /Upload pipeline/);

// Staleness: code edited after the memory was saved is flagged; re-saving clears it.
const pool = (n) => fs.writeFileSync(path.join(proj, "db.ts"), `export const pool = ${n};\n`);
pool(10);
await call("remember", { projectPath: proj, title: "DB pool", content: "Connection pool size is 10.", files: ["db.ts"] });
assert.match(await call("stale", { projectPath: proj }), /up to date/);
assert.doesNotMatch(await call("recall", { projectPath: proj, query: "connection pool", limit: 1 }), /STALE/);
pool(50);
assert.match(await call("stale", { projectPath: proj }), /DB pool \(changed: db\.ts\)/);
assert.match(await call("recall", { projectPath: proj, query: "connection pool", limit: 1 }), /STALE: db\.ts/);
await call("remember", { projectPath: proj, title: "DB pool", content: "Connection pool size is 50.", files: ["db.ts"] });
assert.match(await call("stale", { projectPath: proj }), /up to date/);
assert.match(await call("recall", { projectPath: proj, query: "connection pool", limit: 1 }), /size is 50/);
fs.rmSync(path.join(proj, "db.ts"));
assert.match(await call("stale", { projectPath: proj }), /changed: db\.ts/); // deleted file counts as changed

// Forget removes it from search and from the index.
const id = Number(digest().match(/#(\d+) Auth flow/)[1]);
await call("forget", { id });
assert.doesNotMatch(digest(), /Auth flow/);
assert.doesNotMatch(await call("recall", { projectPath: proj, query: "JWT login" }), /Auth flow/);

// Pre-upgrade memory keyed by path is adopted by its git project.
// (no limit: 1, the hand-made row has no embedding, so it only ranks by keyword and can tie)
assert.match(await call("recall", { projectPath: repo, query: "zebracorn" }), /Legacy/);

// Git project survives a move: memories follow the repo, not the folder path.
fs.writeFileSync(path.join(repo, "cache.ts"), "export const ttl = 60;\n");
await call("remember", { projectPath: repo, title: "Cache TTL", content: "Cache entries live 60 seconds.", files: ["cache.ts"] });
const moved = path.join(parent, "moved");
fs.renameSync(repo, moved);
fs.mkdirSync(path.join(moved, "src"));
assert.match(await call("recall", { projectPath: path.join(moved, "src"), query: "cache lifetime", limit: 1 }), /Cache TTL/);
assert.match(await call("stale", { projectPath: moved }), /up to date/); // file hashes resolve at the new location
await call("remember", { projectPath: moved, title: "Cache TTL", content: "Cache entries live 60 seconds.", files: ["cache.ts"] });
assert.match(fs.readFileSync(path.join(moved, "flashmemory.md"), "utf8"), /Cache TTL/);

// A project set up before the rename keeps its xgmem.md (people's rules files load it with @xgmem.md).
const legacyProj = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "flashmemory-legacy-")));
fs.writeFileSync(path.join(legacyProj, "xgmem.md"), "# old index\n");
await call("remember", { projectPath: legacyProj, title: "Legacy index name", content: "Projects with an xgmem.md keep using it after the rename." });
assert.match(fs.readFileSync(path.join(legacyProj, "xgmem.md"), "utf8"), /Legacy index name/);
assert.ok(!fs.existsSync(path.join(legacyProj, "flashmemory.md")));
assert.ok(fs.existsSync(path.join(home, "xgmem.db")) && !fs.existsSync(path.join(home, "flashmemory.db")), "kept using the existing xgmem.db");

// Parent folder outside any repo searches the projects below it, but not unrelated ones.
assert.match(await call("recall", { projectPath: parent, query: "cache lifetime", limit: 1 }), /Cache TTL/);
assert.doesNotMatch(await call("recall", { projectPath: parent, query: "stripe paddle payments" }), /Billing/);

await client.close();
fs.rmSync(parent, { recursive: true, force: true });
fs.rmSync(proj, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
console.log("FlashMemory e2e: ok");
