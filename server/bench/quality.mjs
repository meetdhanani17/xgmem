// Memory quality checks: duplicates, relevance, recall through the graph, trust, and current vs past.
// Invented records shaped like real complaints; the LLM extraction is scripted (what a model would
// return), so this measures FlashMemory's own logic, not a model.
//   npm run build && DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test \
//     FLASHMEMORY_FALKORDB_URL=redis://127.0.0.1:6380 node bench/quality.mjs [--verbose]
import { createServer } from "node:http";
import { createRequire } from "node:module";

const verbose = process.argv.includes("--verbose");
const replies = {};
const mock = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    const title = /<title>([^<]*)<\/title>/.exec(JSON.parse(body).messages.at(-1).content)?.[1] ?? "";
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(replies[title] ?? { entities: [], claims: [] }) } }] }));
  });
});
await new Promise((r) => mock.listen(0, "127.0.0.1", r));
mock.unref();
Object.assign(process.env, {
  OPENROUTER_API_KEY: "test-key",
  FLASHMEMORY_LLM_URL: `http://127.0.0.1:${mock.address().port}`,
  FLASHMEMORY_EXTRACT_MODEL: "test/model",
  FLASHMEMORY_EXTRACT_PER_MINUTE: "100000",
});
const require = createRequire(import.meta.url);
require("reflect-metadata");
const { createApp } = require("../dist/app.js");
const { assertSafeRole, migrate, pool } = require("../dist/db.js");
const { bootstrap } = require("../dist/admin.js");
const { runKnowledgeOnce } = require("../dist/knowledge/worker.js");
const { closeGraph } = require("../dist/knowledge/graph.js");
await assertSafeRole();
await migrate();
const app = await createApp();
await app.listen(0, "127.0.0.1");
const base = await app.getUrl();
const { token } = await bootstrap(`Quality ${Date.now()}`, `q-${Date.now()}@quality.test`);
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const out = await r.json();
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(out)}`);
  return out;
};
const E = (name, type, ...aliases) => ({ name, type, aliases });
const C = (subject, predicate, object, o = {}) => ({ subject, predicate, object, object_is_entity: false, scope: null, cardinality: "one", valid_from: null, change: false, confidence: 0.95, importance: 7, evidence: null, ...o });
const uses = (s, tool, o) => C(s, "uses_tool", tool, { object_is_entity: true, cardinality: "many", ...o });
/** Saves a memory with the extraction a model would produce for it. */
const save = (title, content, x, o = {}) => {
  if (x) replies[title] = { entities: x[0], claims: x[1] };
  return api("POST", "/v1/memories", { title, content, kind: "fact", origin: "USER_ASSERTED", applies_to: "everywhere", ...o });
};
const drain = async () => {
  while (await runKnowledgeOnce()) {}
};
const find = (q, limit = 5) => api("GET", `/v1/memories/search?limit=${limit}&q=${encodeURIComponent(q)}`);
const facts = (q, limit = 10) => api("GET", `/v1/knowledge/search?limit=${limit}&q=${encodeURIComponent(q)}`);

const results = [];
const check = (group, name, ok, detail = "") => results.push({ group, name, ok: !!ok, detail });
const show = (q, hits) => verbose && console.log(`\n? ${q}\n${hits.map((h, i) => `  ${i + 1}. ${h.title ?? `${h.entity.name} · ${h.predicate}: ${h.value} [${h.status}]`}`).join("\n")}`);

// ---------- records ----------
const geo = E("GeoRef", "PROJECT");
const cdk = [[geo, E("AWS CDK", "TOOL")], [uses("GeoRef", "AWS CDK", { evidence: "AWS CDK" })]];
await save("CDK stack", "The GeoRef infrastructure uses AWS CDK in TypeScript with separate NetworkStack, DatabaseStack and ServiceStack.", cdk);
await save("GeoRef CDK stacks", "GeoRef: AWS CDK (TypeScript) defines the infrastructure as three stacks: NetworkStack, DatabaseStack, ServiceStack.", cdk);
await save("CDK stacks in GeoRef", "GeoRef infrastructure is defined with AWS CDK in TypeScript: NetworkStack, DatabaseStack and ServiceStack are separate stacks.", cdk);
const svc = [[geo, E("ECS Fargate", "SERVICE"), E("SQS", "SERVICE")], [uses("GeoRef", "ECS Fargate"), uses("GeoRef", "SQS")]];
await save("GeoRef AWS services", "GeoRef runs on ECS Fargate with SQS for jobs, S3 for uploads and RDS Postgres.", svc);
await save("AWS services used by GeoRef", "GeoRef uses these AWS services: ECS Fargate, SQS (job queue), S3 (uploads), RDS Postgres.", svc);
// Look-alikes that must never be merged.
await save("Staging database", "The staging database runs on db-staging.internal port 5432.");
await save("Production database", "The production database runs on db-prod.internal port 5432.");
await save("New checkout", "The new checkout is enabled in production.");
await save("New checkout for wholesale", "The new checkout is not enabled in production for wholesale.");

await save("Dental CMS", "Dental CMS turns dictated audio into patient forms. It is built with NestJS, React and Postgres.", [
  [E("Dental CMS", "PROJECT"), E("NestJS", "TOOL"), E("React", "TOOL")],
  [uses("Dental CMS", "NestJS"), uses("Dental CMS", "React")],
]);
await save("LocalMart", "LocalMart is a marketplace for nearby shops: Next.js on the web, Expo for the apps, NestJS behind both.", [
  [E("LocalMart", "PROJECT"), E("Next.js", "TOOL"), E("Expo", "TOOL")],
  [uses("LocalMart", "Next.js"), uses("LocalMart", "Expo")],
]);
// Research notes: about technology and projects in general, not the user's projects.
const note = { origin: "AGENT_INFERRED", kind: "note" };
await save("Memory graph research", "Research on how memory projects store knowledge: vector search versus graph databases, and which technology stacks current memory projects use.", [[E("Memory graphs", "CONCEPT")], [C("Memory graphs", "compared_with", "vector search")]], note);
await save("Gemini API research", "Research notes on the Gemini API: current models, context caching, rate limits, and the technology projects that build on it.", [[E("Gemini API", "SERVICE")], [C("Gemini API", "has_feature", "context caching")]], note);
await save("Trends in technology stacks", "Survey of current technology stacks used in projects during 2026: TypeScript leads, Rust grows.", [[E("TypeScript", "TOOL")], [C("TypeScript", "status", "most used")]], note);
await save("Agent projects overview", "Overview of current open source agent projects and their technology.", [[E("Open source agents", "CONCEPT")], []], note);

await save("Jelani Memory", "Jelani Memory writes children's books that explain hard topics; the first book was A Kids Book About Racism.", [
  [E("Jelani Memory", "PERSON"), E("A Kids Book About Racism", "DOCUMENT")],
  [C("Jelani Memory", "wrote", "A Kids Book About Racism", { object_is_entity: true, cardinality: "many" })],
], note);
await save("Minimalist Entrepreneur", "Sahil Lavingia: start with a community, charge from day one, stay profitable, grow slowly.", [
  [E("Minimalist Entrepreneur", "DOCUMENT"), E("Sahil Lavingia", "PERSON")],
  [C("Minimalist Entrepreneur", "written_by", "Sahil Lavingia", { object_is_entity: true }), C("Minimalist Entrepreneur", "status", "book researched")],
], note);
for (const [t, c] of [
  ["Bookkeeping", "Bookkeeping is done in Zoho Books at the end of each month."],
  ["Booking calls", "Clients book discovery calls through Cal.com."],
  ["Standup", "The team standup is at 10:30 on weekdays."],
  ["Office wifi", "The guest wifi password is on the board near the entrance."],
  ["Invoices", "Invoices go out on the first working day of the month."],
]) await save(t, c, null, note);

// One guess repeated in near-copies, against one statement by the user with a quote.
const owner = (who, o) => [[E("Billing", "SERVICE")], [C("Billing", "owned_by", who, { cardinality: "many", ...o })]];
await save("Billing ownership guess", "It looks like Billing is probably owned by Ravi, judging by the commit history.", owner("Ravi", { confidence: 1 }), note);
await save("Billing ownership", "Judging by the commit history it looks like Billing is probably owned by Ravi.", owner("Ravi", { confidence: 1 }), note);
await save("Billing owner", "Billing is owned by Priya since the March handover.", owner("Priya", { confidence: 0.9, evidence: "Billing is owned by Priya" }));

// Then, now and planned.
const gpu = (v, o) => [[geo], [C("GeoRef", "gpu_instance", v, o)]];
await save("GeoRef GPU setup during implementation", "While we were building GeoRef, the GPU workers ran on g4dn.xlarge.", gpu("g4dn.xlarge", { state: "past", evidence: "the GPU workers ran on g4dn.xlarge" }));
await save("GeoRef GPU in production", "GeoRef production GPU workers run on g5.2xlarge.", gpu("g5.2xlarge", { state: "current", evidence: "GPU workers run on g5.2xlarge" }));
await save("GeoRef GPU plan", "We plan to move the GeoRef GPU workers to g6e.xlarge next quarter.", gpu("g6e.xlarge", { state: "planned", change: true, evidence: "plan to move the GeoRef GPU workers to g6e.xlarge" }));
// A list stated in one memory is not a conflict with itself.
await save("Handbook structure", "The handbook has three parts: principles, case studies and a glossary.", [[E("Handbook", "DOCUMENT")], ["principles", "case studies", "glossary"].map((v) => C("Handbook", "contains", v))]);
await drain();
// A changed value under the same title.
await save("API rate limit", "The public API allows 60 requests per minute.");
const changed = await save("API rate limit", "The public API allows 120 requests per minute.");
await drain();

// ---------- 1 duplicates ----------
const all = await api("GET", "/v1/memories?limit=100");
const titled = (re) => all.filter((m) => re.test(`${m.title} ${m.content}`));
check("duplicates", "three CDK stack saves leave one memory", titled(/NetworkStack/).length === 1, `${titled(/NetworkStack/).length}`);
check("duplicates", "two GeoRef AWS service saves leave one memory", titled(/RDS Postgres/).length === 1, `${titled(/RDS Postgres/).length}`);
check("duplicates", "staging and production database stay separate", titled(/port 5432/).length === 2);
check("duplicates", "enabled and not enabled stay separate", titled(/new checkout/i).length === 2);
const limits = titled(/requests per minute/);
check("duplicates", "a changed value replaces the old one", limits.length === 1 && /120/.test(limits[0].content), `${limits.length}`);
check("duplicates", "the old value stays in history", (await api("GET", `/v1/memories/${changed.id}`)).supersedes_id);

// ---------- 2 relevance ----------
const PROJECTS = /GeoRef|Dental CMS|LocalMart/;
for (const q of ["What are my current projects and their technology stacks?", "current projects and technology stacks"]) {
  const h = await find(q);
  show(q, h);
  const top = h.slice(0, 5);
  const seen = ["GeoRef", "Dental CMS", "LocalMart"].filter((p) => top.some((m) => `${m.title} ${m.content}`.includes(p)));
  check("relevance", `"${q}": all three projects in the top 5`, seen.length === 3, seen.join(", "));
  check("relevance", `"${q}": the first three results are projects`, h.length >= 3 && h.slice(0, 3).every((m) => PROJECTS.test(`${m.title} ${m.content}`)));
}

// ---------- 3 recall ----------
for (const q of ["which books have I researched", "book research"]) {
  const h = await find(q);
  show(q, h);
  check("recall", `"${q}": Jelani Memory found`, h.some((m) => m.title === "Jelani Memory"));
  check("recall", `"${q}": Minimalist Entrepreneur found`, h.some((m) => m.title === "Minimalist Entrepreneur"));
}
{
  const h = await find("Sahil Lavingia");
  check("recall", "author name finds the book", h[0]?.title === "Minimalist Entrepreneur");
}

// ---------- 4 trust ----------
{
  const r = await facts("who owns Billing");
  show("who owns Billing", r.claims);
  const at = (v) => r.claims.findIndex((c) => c.predicate === "owned_by" && c.value === v);
  check("trust", "what the user stated ranks above a repeated guess", at("Priya") >= 0 && (at("Ravi") < 0 || at("Priya") < at("Ravi")));
  const guess = r.claims[at("Ravi")];
  check("trust", "a guess the model rated 1.00 is not shown as high trust", !guess || (guess.trust && guess.trust.level !== "high"), guess?.trust?.level ?? "no trust shown");
}
{
  const r = await facts("Handbook contains");
  check("trust", "a list from one memory is not a conflict", r.claims.filter((c) => c.entity.name === "Handbook").every((c) => c.status !== "DISPUTED") && r.claims.length >= 3);
}

// ---------- 5 time ----------
{
  const q = "which GPU instance does GeoRef use";
  const r = await facts(q);
  show(q, r.claims);
  const of = (v) => r.claims.find((c) => c.value === v);
  check("time", "production value is current, not in conflict", of("g5.2xlarge")?.status === "ACTIVE", of("g5.2xlarge")?.status);
  check("time", "the plan is marked as planned", of("g6e.xlarge")?.status === "PLANNED", of("g6e.xlarge")?.status ?? "not returned");
  check("time", "the implementation-time value is not current", !of("g4dn.xlarge") || of("g4dn.xlarge").status === "HISTORICAL", of("g4dn.xlarge")?.status ?? "left out");
  const h = await find(q);
  show(q, h);
  const at = (t) => h.findIndex((m) => m.title === t);
  check("time", "the production memory ranks above the old setup", at("GeoRef GPU in production") >= 0 && (at("GeoRef GPU setup during implementation") < 0 || at("GeoRef GPU in production") < at("GeoRef GPU setup during implementation")));
  const old = h[at("GeoRef GPU setup during implementation")];
  check("time", "the old memory is labelled as outdated", !old || old.notes?.length, old ? JSON.stringify(old.notes ?? null) : "left out");
}

// ---------- nothing matches ----------
check("floor", "gibberish still returns nothing", (await find("zxqv plorp wibble")).length === 0);
check("floor", "an off-topic question returns nothing", (await find("best recipe for sourdough bread")).length === 0);

const groups = [...new Set(results.map((r) => r.group))];
for (const g of groups) {
  const rs = results.filter((r) => r.group === g);
  console.log(`\n${g}: ${rs.filter((r) => r.ok).length}/${rs.length}`);
  for (const r of rs) console.log(`  ${r.ok ? "ok  " : "FAIL"} ${r.name}${!r.ok && r.detail ? ` (${r.detail})` : ""}`);
}
console.log(`\ntotal ${results.filter((r) => r.ok).length}/${results.length}`);
await app.close();
await closeGraph();
await pool.end();
process.exit(0);
