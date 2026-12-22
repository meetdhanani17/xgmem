// Knowledge graph store and retrieval against a real FalkorDB, on throwaway graphs. Needs the compiled
// knowledge engine (server/engine/ or FLASHMEMORY_ENGINE; its own tests live with it) and
// FLASHMEMORY_FALKORDB_URL (e.g. redis://localhost:6380).
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { engine: E, engineAvailable, engineError } = require("../dist/knowledge/engine.js");
const Q = require("../dist/knowledge/retrieve.js");

const AT = "2026-12-09T10:00:00.000Z";
const source = (id, o = {}) => ({
  sourceId: id,
  memoryId: null,
  title: `title ${id}`,
  kind: "note",
  context: null,
  origin: null,
  observedAt: AT,
  supersedesId: null,
  contentHash: id,
  ...o,
});
const claim = (o = {}) => ({
  subject: "Dental AI",
  predicate: "uses_gpu_instance",
  object: "G6e",
  objectIsEntity: false,
  scope: "production",
  cardinality: "one",
  validFrom: null,
  change: false,
  confidence: 0.9,
  importance: 8,
  evidence: null,
  chunk: 0,
  ...o,
});

const skip = !engineAvailable() ? engineError() : !process.env.FLASHMEMORY_FALKORDB_URL && "FLASHMEMORY_FALKORDB_URL not set";

test("graph: store and retrieval on FalkorDB", { skip }, async (t) => {
  const G = require("../dist/knowledge/graph.js");
  const S = require("../dist/knowledge/store.js");
  const name = G.graphNameFor("00000000-0000-4000-8000-" + Date.now().toString(16).padStart(12, "0").slice(-12));
  await G.dropGraph(name);
  const g = await G.graph(name);
  t.after(async () => {
    await G.dropGraph(name);
    await G.closeGraph();
  });
  // Synthetic 384-d vectors: one hot dimension per topic, so similarity is controlled.
  const vec = (i) => Array.from({ length: G.EMBED_DIM }, (_, k) => (k === i ? 1 : 0.001));
  const ingest = async (src, content, claims, entities, topic, eventId = `ev-${src.sourceId}`) => {
    const prepared = E.prepare({ title: src.title, content, llm: false });
    const cs = prepared.chunks.map((c) => ({ chunkId: E.chunkId(src.sourceId, c.idx), idx: c.idx, text: c.text, embedding: vec(topic) }));
    const ex = { version: prepared.version, model: "t", entities, claims, mentions: prepared.mentions };
    const candidates = await S.entityCandidates(g, E.lookupNames(ex), entities.map((e) => e.name));
    const ids = E.resolveEntities({ extraction: ex, candidates }).filter((e) => !e.isNew).map((e) => e.entityId);
    const p = E.plan({
      source: src,
      chunks: cs,
      extraction: ex,
      candidates,
      facts: await S.factsOf(g, ids),
      revisedClaims: src.supersedesId ? await S.claimsOfSource(g, src.supersedesId) : [],
    });
    await S.applyPlan(g, p, eventId);
    return p;
  };
  const ents = [{ name: "Dental AI", type: "PROJECT", aliases: ["dentai"] }];
  const state = async () =>
    (await G.read(g, "MATCH (:Entity {normalized_name: 'dental ai'})-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim) RETURN c.value_text AS v, c.status AS s ORDER BY v")).map((r) => `${r.v}:${r.s}`).join(" ");
  const counts = async () => (await G.read(g, "MATCH (n) RETURN count(n) AS n"))[0].n;

  await ingest(source("s1", { observedAt: "2026-11-01T00:00:00.000Z" }), "Dental AI uses G6e in production. GPU_POOL_SIZE is in deploy/gpu.yaml.", [claim({ evidence: "Dental AI uses G6e" })], ents, 1);
  await ingest(source("s2"), "dentai: G6e in prod.", [claim({ subject: "dentai" })], [{ name: "dentai", type: "PROJECT", aliases: [] }], 1);
  assert.equal(await state(), "G6e:ACTIVE", "alias resolved to the same entity; reinforced");
  await ingest(source("s3"), "Dental AI moved to A100 on Dec 1.", [claim({ object: "A100", change: true, validFrom: "2026-12-01T00:00:00.000Z" })], ents, 1);
  assert.equal(await state(), "A100:ACTIVE G6e:SUPERSEDED");
  await ingest(source("s4"), "Dental AI uses H100 in production.", [claim({ object: "H100" })], ents, 1);
  assert.equal(await state(), "A100:DISPUTED G6e:SUPERSEDED H100:DISPUTED");
  const before = await counts();
  await ingest(source("s4"), "Dental AI uses H100 in production.", [claim({ object: "H100" })], ents, 1);
  assert.equal(await counts(), before, "replaying an event adds nothing");
  assert.equal(await state(), "A100:DISPUTED G6e:SUPERSEDED H100:DISPUTED");
  assert.equal(await S.appliedEvent(g, "s4"), "ev-s4");
  // personal source tied to another repo, on a different topic
  await ingest(source("s5", { context: "repo:github.com/other/repo" }), "Billing Service uses Stripe.", [claim({ subject: "Billing Service", predicate: "uses_provider", object: "Stripe", scope: null })], [{ name: "Billing Service", type: "SERVICE", aliases: [] }], 2);

  // exact identifier: no vector needed, the chunk that mentions it comes back
  let r = await Q.retrieveGraph(g, { text: "GPU_POOL_SIZE", vector: null, limit: 10, history: false, contextKeys: null });
  assert.equal(r.mode, "exact");
  assert.equal(r.seeds[0].how, "identifier");
  assert.ok(r.passages.some((p) => p.sourceId === "s1"));

  // hybrid: current claims only, disputed ones flagged, with evidence
  r = await Q.retrieveGraph(g, { text: "which GPU does Dental AI use", vector: vec(1), limit: 10, history: false, contextKeys: null });
  assert.equal(r.mode, "hybrid");
  assert.deepEqual(r.claims.map((c) => `${c.value}:${c.status}`).sort(), ["A100:DISPUTED", "H100:DISPUTED"]);
  assert.ok(r.claims.every((c) => c.contradicts.length === 1 && c.sources.length >= 1));
  assert.ok(r.claims.every((c) => c.why.S > 0.99), "similarity from the supporting chunks");
  r = await Q.retrieveGraph(g, { text: "which GPU does Dental AI use", vector: vec(1), limit: 10, history: true, contextKeys: null });
  const g6e = r.claims.find((c) => c.value === "G6e");
  assert.equal(g6e.status, "SUPERSEDED");
  assert.equal(new Set(g6e.sources.map((s) => s.sourceId)).size, 2, "both sources that said it");
  assert.ok(g6e.supersededBy.length === 1);

  // context: a personal source tied to another repo stays out of scope
  r = await Q.retrieveGraph(g, { text: "Billing Service provider", vector: vec(2), limit: 10, history: false, contextKeys: ["repo:github.com/acme/app"] });
  assert.equal(r.claims.length, 0);
  assert.equal(r.passages.length, 0);
  r = await Q.retrieveGraph(g, { text: "Billing Service provider", vector: vec(2), limit: 10, history: false, contextKeys: ["repo:github.com/other/repo"] });
  assert.equal(r.claims[0].value, "Stripe");

  // entity and history views
  const dental = (await G.read(g, "MATCH (e:Entity {normalized_name: 'dental ai'}) RETURN e.entity_id AS id"))[0].id;
  const e = await Q.entityDetail(g, dental);
  assert.ok(e.aliases.includes("dentai"));
  assert.equal(e.claims.length, 3);
  const h = await Q.claimHistory(g, g6e.claimId);
  assert.deepEqual(h.timeline.map((c) => c.value), ["G6e", "A100", "H100"]);
  assert.deepEqual(h.current.length, 2);

  // forget: H100 gone and A100 current again; then everything gone
  assert.equal((await S.forgetSources(g, ["s4"])).claims, 1);
  assert.equal(await state(), "A100:ACTIVE G6e:SUPERSEDED");
  await S.forgetSources(g, ["s3"]);
  assert.equal(await state(), "G6e:ACTIVE");
  await S.forgetSources(g, ["s1", "s2", "s5"]);
  assert.equal(await counts(), 0, "nothing a forgotten source said is left");
});
