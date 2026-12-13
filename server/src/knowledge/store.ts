import type { Graph } from "falkordb";
import { read, write } from "./graph";
import { type ClaimStatus, type EntityCandidate, engine, type ExistingClaim, type ExistingFact, type Plan } from "./engine";

// Reads that feed the reconciliation planner, and the writes that apply its plan. Every write is a
// MERGE on a content-derived id or a plain SET of a decided value, so applying a plan twice (a retried
// event, a crash between batches) leaves the graph exactly as applying it once.
//
// ponytail: a plan is applied as several queries, not one transaction; idempotent replay is what makes
// a partial apply safe. Fold into one query per event if FalkorDB multi-statement atomicity is needed.

const CANDIDATE_RETURN = `e.entity_id AS entityId, e.canonical_name AS canonicalName, e.normalized_name AS normalizedName,
  e.entity_type AS entityType, [(e)<-[:RESOLVES_TO]-(a:Alias) | a.normalized_name] AS aliases`;

/** Existing entities that could be what the extracted names refer to: exact name/alias hits, plus
 * full-text candidates for fuzzy matching of model-named entities. */
export async function entityCandidates(g: Graph, names: string[], fuzzyNames: string[]): Promise<EntityCandidate[]> {
  if (!names.length) return [];
  const rows = [
    ...(await read<EntityCandidate>(g, `MATCH (e:Entity) WHERE e.normalized_name IN $names RETURN ${CANDIDATE_RETURN}`, { names })),
    ...(await read<EntityCandidate>(
      g,
      `MATCH (a0:Alias)-[:RESOLVES_TO]->(e:Entity) WHERE a0.normalized_name IN $names RETURN DISTINCT ${CANDIDATE_RETURN}`,
      { names }
    )),
  ];
  const q = engine.fulltextQuery(fuzzyNames.join(" "), 30);
  if (q)
    rows.push(
      ...(await read<EntityCandidate>(
        g,
        `CALL db.idx.fulltext.queryNodes('Entity', $q) YIELD node AS e, score RETURN ${CANDIDATE_RETURN} ORDER BY score DESC LIMIT 60`,
        { q }
      ))
    );
  const by = new Map<string, EntityCandidate>();
  for (const r of rows) by.set(r.entityId, { ...r, aliases: (r.aliases ?? []).filter(Boolean) });
  return [...by.values()];
}

type ClaimRow = {
  entityId: string;
  factId: string;
  predicate: string;
  scopeKey: string | null;
  cardinality: "one" | "many" | null;
  claimId: string | null;
  valueText: string;
  valueNorm: string;
  status: ClaimStatus;
  validFrom: string | null;
  confidence: number;
  sourceIds: string[];
};
const CLAIM_RETURN = `c.claim_id AS claimId, c.value_text AS valueText, c.value_norm AS valueNorm, c.status AS status,
  c.valid_from AS validFrom, c.confidence AS confidence, [(c)-[s:SUPPORTED_BY]->(:Chunk) | s.source_id] AS sourceIds`;

const toClaim = (r: ClaimRow): ExistingClaim => ({
  claimId: r.claimId!,
  valueText: r.valueText,
  valueNorm: r.valueNorm,
  status: r.status,
  validFrom: r.validFrom ?? null,
  confidence: Number(r.confidence ?? 0),
  sourceIds: [...new Set(r.sourceIds ?? [])],
});

/** The facts of these entities, each with all its claims. */
export async function factsOf(g: Graph, entityIds: string[]): Promise<ExistingFact[]> {
  if (!entityIds.length) return [];
  const rows = await read<ClaimRow>(
    g,
    `MATCH (e:Entity)-[:HAS_FACT]->(f:Fact) WHERE e.entity_id IN $ids
     OPTIONAL MATCH (f)-[:HAS_CLAIM]->(c:Claim)
     RETURN e.entity_id AS entityId, f.fact_id AS factId, f.predicate AS predicate, f.scope_key AS scopeKey,
            f.cardinality AS cardinality, ${CLAIM_RETURN}`,
    { ids: entityIds }
  );
  const by = new Map<string, ExistingFact>();
  for (const r of rows) {
    const f = by.get(r.factId) ?? {
      factId: r.factId,
      entityId: r.entityId,
      predicate: r.predicate,
      scopeKey: r.scopeKey ?? "",
      cardinality: r.cardinality ?? "one",
      claims: [],
    };
    if (r.claimId) f.claims.push(toClaim(r));
    by.set(r.factId, f);
  }
  return [...by.values()];
}

/** Claims supported by a source (for an edited memory: what the previous version said). */
export async function claimsOfSource(g: Graph, sourceId: string): Promise<ExistingClaim[]> {
  const rows = await read<ClaimRow>(
    g,
    `MATCH (c:Claim)-[s0:SUPPORTED_BY]->(:Chunk) WHERE s0.source_id = $sid
     WITH DISTINCT c RETURN ${CLAIM_RETURN}`,
    { sid: sourceId }
  );
  return rows.map(toClaim);
}

/** Whether this exact event was already applied to the graph (fast no-op on redelivery). */
export async function appliedEvent(g: Graph, sourceId: string): Promise<string | null> {
  const r = await read<{ ev: string | null }>(g, "MATCH (s:Source {source_id: $sid}) RETURN s.applied_event AS ev", { sid: sourceId });
  return r[0]?.ev ?? null;
}

/** Predicates already used in this graph, most common first: the extractor reuses them. */
export async function knownPredicates(g: Graph, limit = 60): Promise<string[]> {
  const r = await read<{ p: string }>(g, "MATCH (f:Fact) RETURN f.predicate AS p, count(*) AS n ORDER BY n DESC LIMIT $limit", { limit });
  return r.map((x) => x.p);
}

/** Applies a plan. `eventId` is recorded on the Source last, as the "this event is done" marker. */
export async function applyPlan(g: Graph, p: Plan, eventId: string) {
  const s = p.source;
  await write(
    g,
    `MERGE (s:Source {source_id: $sid})
     SET s.memory_id = $memoryId, s.title = $title, s.kind = $kind, s.context = $context, s.origin = $origin,
         s.observed_at = $observedAt, s.supersedes_id = $supersedesId, s.content_hash = $hash, s.status = 'active'`,
    {
      sid: s.sourceId,
      memoryId: s.memoryId,
      title: s.title,
      kind: s.kind,
      context: s.context,
      origin: s.origin,
      observedAt: s.observedAt,
      supersedesId: s.supersedesId,
      hash: s.contentHash,
    }
  );
  if (s.supersedesId) await write(g, "MATCH (p:Source {source_id: $id}) SET p.status = 'superseded'", { id: s.supersedesId });

  const withVec = p.chunks.filter((c) => c.embedding);
  const noVec = p.chunks.filter((c) => !c.embedding);
  const CHUNK = `UNWIND $rows AS r MATCH (s:Source {source_id: $sid})
     MERGE (c:Chunk {chunk_id: r.chunkId}) SET c.source_id = $sid, c.idx = r.idx, c.text = r.text`;
  if (withVec.length) await write(g, `${CHUNK}, c.embedding = vecf32(r.embedding) MERGE (c)-[:PART_OF]->(s)`, { sid: s.sourceId, rows: withVec });
  if (noVec.length) await write(g, `${CHUNK} MERGE (c)-[:PART_OF]->(s)`, { sid: s.sourceId, rows: noVec });

  if (p.entities.length) {
    await write(
      g,
      `UNWIND $rows AS r MERGE (e:Entity {entity_id: r.entityId})
       ON CREATE SET e.canonical_name = r.canonicalName, e.normalized_name = r.normalizedName, e.canonical_key = r.canonicalKey,
                     e.entity_type = r.entityType, e.created_at = $at, e.aliases_text = ''`,
      { rows: p.entities, at: s.observedAt }
    );
    const aliases = p.entities.flatMap((e) => e.aliases.map((name) => ({ entityId: e.entityId, aliasId: engine.stableId("als", e.entityId, name), name })));
    if (aliases.length) {
      await write(
        g,
        `UNWIND $rows AS r MATCH (e:Entity {entity_id: r.entityId})
         MERGE (a:Alias {alias_id: r.aliasId}) ON CREATE SET a.normalized_name = r.name, a.name = r.name
         MERGE (a)-[:RESOLVES_TO]->(e)`,
        { rows: aliases }
      );
      // Full-text over names covers aliases too.
      await write(
        g,
        `UNWIND $ids AS id MATCH (e:Entity {entity_id: id})
         WITH e, [(e)<-[:RESOLVES_TO]-(a:Alias) | a.name] AS names
         SET e.aliases_text = reduce(t = '', n IN names | t + ' ' + n)`,
        { ids: [...new Set(aliases.map((a) => a.entityId))] }
      );
    }
  }
  if (p.mentions.length)
    await write(g, "UNWIND $rows AS r MATCH (c:Chunk {chunk_id: r.chunkId}), (e:Entity {entity_id: r.entityId}) MERGE (c)-[:MENTIONS]->(e)", {
      rows: p.mentions,
    });
  if (p.facts.length)
    await write(
      g,
      `UNWIND $rows AS r MATCH (e:Entity {entity_id: r.entityId})
       MERGE (f:Fact {fact_id: r.factId})
       ON CREATE SET f.predicate = r.predicate, f.scope_key = r.scopeKey, f.cardinality = r.cardinality, f.created_at = $at
       MERGE (e)-[:HAS_FACT]->(f)`,
      { rows: p.facts, at: s.observedAt }
    );
  if (p.claims.length)
    await write(
      g,
      `UNWIND $rows AS r MATCH (f:Fact {fact_id: r.factId})
       MERGE (c:Claim {claim_id: r.claimId})
       ON CREATE SET c.value_text = r.valueText, c.value_norm = r.valueNorm, c.object_entity_id = r.objectEntityId,
                     c.confidence = r.confidence, c.importance = r.importance, c.valid_from = r.validFrom,
                     c.observed_at = r.observedAt, c.recorded_at = r.observedAt, c.status = 'ACTIVE'
       ON MATCH SET c.confidence = CASE WHEN c.confidence >= r.confidence THEN c.confidence ELSE r.confidence END,
                    c.importance = CASE WHEN c.importance >= r.importance THEN c.importance ELSE r.importance END,
                    c.valid_from = coalesce(c.valid_from, r.validFrom)
       MERGE (f)-[:HAS_CLAIM]->(c)`,
      { rows: p.claims }
    );
  if (p.supports.length)
    await write(
      g,
      `UNWIND $rows AS r MATCH (c:Claim {claim_id: r.claimId}), (k:Chunk {chunk_id: r.chunkId})
       MERGE (c)-[s:SUPPORTED_BY {source_id: r.sourceId}]->(k) SET s.quote = r.quote, s.confidence = r.confidence`,
      { rows: p.supports }
    );
  if (p.statuses.length)
    await write(
      g,
      "UNWIND $rows AS r MATCH (c:Claim {claim_id: r.claimId}) SET c.status = r.status, c.valid_until = r.validUntil, c.status_reason = r.reason",
      { rows: p.statuses }
    );
  if (p.supersedes.length)
    await write(g, "UNWIND $rows AS r MATCH (a:Claim {claim_id: r.from}), (b:Claim {claim_id: r.to}) MERGE (a)-[:SUPERSEDES]->(b)", {
      rows: p.supersedes,
    });
  if (p.contradicts.length)
    await write(g, "UNWIND $rows AS r MATCH (a:Claim {claim_id: r.a}), (b:Claim {claim_id: r.b}) MERGE (a)-[:CONTRADICTS]->(b)", {
      rows: p.contradicts,
    });
  if (p.relations.length)
    await write(
      g,
      `UNWIND $rows AS r MATCH (a:Entity {entity_id: r.from}), (b:Entity {entity_id: r.to})
       MERGE (a)-[x:RELATED_TO {claim_id: r.claimId}]->(b) SET x.predicate = r.predicate`,
      { rows: p.relations }
    );
  await write(g, "MATCH (s:Source {source_id: $sid}) SET s.applied_event = $ev", { sid: s.sourceId, ev: eventId });
}

/** Removes forgotten sources and everything only they supported: their chunks, claims no other
 * source supports, and facts, entities and aliases left with nothing. A claim that one of the deleted
 * claims had superseded or contradicted becomes current again if nothing else still does. This is a
 * real delete, unlike an update: `forget` promises the content is gone. */
export async function forgetSources(g: Graph, sourceIds: string[]) {
  if (!sourceIds.length) return { claims: 0 };
  const ids = { ids: sourceIds };
  const claims = await read<{ id: string; others: number; factId: string }>(
    g,
    `MATCH (c:Claim)-[s:SUPPORTED_BY]->(:Chunk) WHERE s.source_id IN $ids
     WITH DISTINCT c
     OPTIONAL MATCH (c)-[o:SUPPORTED_BY]->(:Chunk) WHERE NOT o.source_id IN $ids
     WITH c, count(o) AS others
     MATCH (f:Fact)-[:HAS_CLAIM]->(c)
     RETURN c.claim_id AS id, others, f.fact_id AS factId`,
    ids
  );
  const orphans = claims.filter((c) => Number(c.others) === 0).map((c) => c.id);
  const neighbours = orphans.length
    ? (
        await read<{ id: string }>(
          g,
          `MATCH (d:Claim)-[:SUPERSEDES|CONTRADICTS]-(o:Claim) WHERE d.claim_id IN $orphans AND NOT o.claim_id IN $orphans
           RETURN DISTINCT o.claim_id AS id`,
          { orphans }
        )
      ).map((r) => r.id)
    : [];
  const entities = (
    await read<{ id: string }>(
      g,
      `MATCH (k:Chunk)-[:MENTIONS]->(e:Entity) WHERE k.source_id IN $ids RETURN DISTINCT e.entity_id AS id
       UNION
       MATCH (e:Entity)-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim) WHERE c.claim_id IN $orphans RETURN DISTINCT e.entity_id AS id`,
      { ...ids, orphans }
    )
  ).map((r) => r.id);

  await write(g, "MATCH ()-[x:RELATED_TO]->() WHERE x.claim_id IN $orphans DELETE x", { orphans });
  await write(g, "MATCH (c:Claim) WHERE c.claim_id IN $orphans DETACH DELETE c", { orphans });
  await write(g, "MATCH (k:Chunk) WHERE k.source_id IN $ids DETACH DELETE k", ids);
  await write(g, "MATCH (s:Source) WHERE s.source_id IN $ids DETACH DELETE s", ids);
  // Supports of surviving claims pointed at the deleted chunks and are gone with them.
  await write(
    g,
    `UNWIND $ids AS id MATCH (o:Claim {claim_id: id})
     WHERE o.status = 'SUPERSEDED' AND NOT ()-[:SUPERSEDES]->(o)
     SET o.status = 'ACTIVE', o.valid_until = NULL, o.status_reason = NULL`,
    { ids: neighbours }
  );
  await write(
    g,
    `UNWIND $ids AS id MATCH (o:Claim {claim_id: id})
     WHERE o.status = 'DISPUTED' AND NOT (o)-[:CONTRADICTS]-()
     SET o.status = 'ACTIVE', o.status_reason = NULL`,
    { ids: neighbours }
  );
  const factIds = [...new Set(claims.map((c) => c.factId))];
  await write(g, "UNWIND $ids AS id MATCH (f:Fact {fact_id: id}) WHERE NOT (f)-[:HAS_CLAIM]->() DETACH DELETE f", { ids: factIds });
  await write(
    g,
    `UNWIND $ids AS id MATCH (e:Entity {entity_id: id})
     WHERE NOT (e)-[:HAS_FACT]->() AND NOT ()-[:MENTIONS]->(e) AND NOT (e)-[:RELATED_TO]-()
     OPTIONAL MATCH (a:Alias)-[:RESOLVES_TO]->(e)
     DETACH DELETE a, e`,
    { ids: entities }
  );
  return { claims: orphans.length };
}
