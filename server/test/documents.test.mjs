// Document import end to end: upload (PDF, Word, text) -> text extraction -> worker -> LLM -> memories.
// Needs Postgres: DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test npm test
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";

// A stand-in for OpenRouter: answers memory extraction per document title, and records what it was sent.
const llm = { prompts: [], replies: {} };
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    const user = JSON.parse(body).messages.at(-1).content;
    llm.prompts.push(user);
    const title = /<title>([^<]*)<\/title>/.exec(user)?.[1] ?? "";
    res.setHeader("content-type", "application/json");
    const reply = JSON.stringify(llm.replies[title] ?? { memories: [] });
    res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
mock.unref();
process.env.OPENROUTER_API_KEY = "test-key";
process.env.FLASHMEMORY_LLM_URL = `http://127.0.0.1:${mock.address().port}`;
process.env.FLASHMEMORY_EXTRACT_PER_MINUTE = "100000";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const fixture = (f) => fs.readFileSync(new URL(`./fixtures/${f}`, import.meta.url));

test("document import", { skip: !process.env.DATABASE_URL && "DATABASE_URL not set" }, async (t) => {
  const { createApp } = require("../dist/app.js");
  const { assertSafeRole, migrate, pool } = require("../dist/db.js");
  const { bootstrap } = require("../dist/admin.js");
  const { resetRateLimit } = require("../dist/llm.js");
  const docs = require("../dist/documents.js");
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
    while (await docs.runOnce()) {}
  };

  const run = Date.now().toString(36);
  const as = (token) => async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const uploadAs = (token) => async (file, query, bytes = fixture(file)) => {
    const r = await fetch(`${base}/v1/documents?${new URLSearchParams({ filename: file, ...query })}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body: bytes,
    });
    return { status: r.status, body: await r.json() };
  };

  const aliceToken = (await bootstrap(`Docs ${run}`, `alice-${run}@docs.test`)).token;
  const alice = as(aliceToken);
  const upload = uploadAs(aliceToken);
  const eveToken = (await bootstrap(`Docs other ${run}`, `eve-${run}@other.test`)).token;
  assert.equal((await alice("POST", "/v1/admin/projects", { name: "globex" })).status, 201);

  const brief = (title) => ({
    memories: [
      { title: "Globex retainer", content: "Globex Inc. signed a 12-month social media retainer starting 2027-02-01, budget 8,000 USD per month.", kind: "fact", scope: "workspace", confidence: 0.9 },
      { title: "Hana Ito approves Globex posts", content: "Hana Ito, Head of Brand at Globex, approves every post before it goes live; prefers Slack over email.", kind: "person", scope: "workspace", confidence: 0.85 },
      { title: "Maybe a podcast", content: "Someone might start a podcast at some point.", kind: "note", scope: "workspace", confidence: 0.3 },
    ],
  });

  await t.test("PDF: text extracted, memories saved in the workspace, text deleted", async () => {
    llm.replies["globex-brief.pdf"] = brief();
    const r = await upload("globex-brief.pdf", { workspace: "globex" });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.format, "pdf");
    assert.equal(r.body.space, "workspace:globex");
    assert.equal(r.body.status, "pending");
    await drain();
    const prompt = llm.prompts.find((p) => p.includes("<title>globex-brief.pdf</title>"));
    assert.match(prompt, /Hana Ito, Head of Brand/);
    assert.match(prompt, /renewal is reviewed in January 2028/); // page two
    const d = await alice("GET", `/v1/documents/${r.body.id}`);
    assert.equal(d.body.status, "done");
    assert.equal(d.body.found, 2); // the 0.3-confidence one is filtered out
    assert.equal(d.body.saved, 2);
    assert.deepEqual(d.body.memories.map((m) => m.kind).sort(), ["fact", "person"]);
    const content = await pool.query("SELECT content FROM document_imports WHERE id = $1", [r.body.id]);
    assert.equal(content.rows[0].content, null);
    const m = await alice("GET", `/v1/memories/${d.body.memories[0].id}`);
    assert.equal(m.body.space, "workspace:globex");
    assert.equal(m.body.source_document.filename, "globex-brief.pdf");
    const hits = await alice("GET", `/v1/memories/search?q=${encodeURIComponent("who approves Globex posts")}&workspace=globex&scope=workspace`);
    assert.ok(hits.body.some((h) => h.title === "Hana Ito approves Globex posts"));
  });

  await t.test("Word (.docx and .doc) and text: the same facts are not saved twice", async () => {
    for (const f of ["globex-brief.docx", "globex-brief.doc", "globex-brief.txt"]) {
      llm.replies[f] = brief();
      const r = await upload(f, { workspace: "globex" });
      assert.equal(r.status, 202, `${f}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.format, f.split(".").pop());
      await drain();
      const d = await alice("GET", `/v1/documents/${r.body.id}`);
      assert.equal(d.body.status, "done");
      assert.equal(d.body.found, 2);
      assert.equal(d.body.saved, 0, `${f}: duplicates of the PDF's memories`);
      assert.ok(llm.prompts.some((p) => p.includes(`<title>${f}</title>`) && p.includes("Hana Ito")), f);
    }
    const list = await alice("GET", "/v1/documents");
    assert.equal(list.body.length, 4);
    assert.ok(list.body.every((x) => x.space === "workspace:globex" && x.status === "done"));
  });

  await t.test("personal by default, secrets redacted before the LLM sees them", async () => {
    const text = Buffer.from("My notes\n\nThe staging password is in the vault. Key: sk-ant-api03-" + "a".repeat(90) + "\n\nI like weekly reports on Fridays.");
    llm.replies["notes.md"] = { memories: [{ title: "Weekly reports on Fridays", content: "I like weekly reports sent on Fridays.", kind: "preference", scope: "workspace", confidence: 0.9 }] };
    const r = await upload("notes.md", {}, text);
    assert.equal(r.status, 202);
    assert.equal(r.body.space, "personal");
    await drain();
    const prompt = llm.prompts.find((p) => p.includes("<title>notes.md</title>"));
    assert.ok(!prompt.includes("sk-ant-api03"), "secret reached the LLM");
    assert.equal((await alice("GET", `/v1/documents/${r.body.id}`)).body.saved, 1);
  });

  await t.test("bad uploads are refused", async () => {
    assert.equal((await upload("sheet.xlsx", { workspace: "globex" }, fixture("globex-brief.docx"))).status, 400); // zip, not .docx
    assert.equal((await upload("image.png", {}, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))).status, 400);
    assert.equal((await upload("empty.txt", {}, Buffer.from("  \n "))).status, 400);
    assert.equal((await upload("big.txt", {}, Buffer.alloc(11 * 1024 * 1024, 97))).status, 413);
    assert.equal((await upload("x.txt", { workspace: "no-such-workspace" }, Buffer.from("Some text that is long enough."))).status, 404);
  });

  await t.test("imports are private to the uploader", async () => {
    const mine = (await alice("GET", "/v1/documents")).body;
    const eve = as(eveToken);
    assert.equal((await eve("GET", "/v1/documents")).body.length, 0);
    assert.equal((await eve("GET", `/v1/documents/${mine[0].id}`)).status, 404);
  });
});
