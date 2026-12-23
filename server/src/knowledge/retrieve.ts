import "../env"; // old XGMEM_* setting names still work
import type { Graph } from "falkordb";
import { type ClaimStatus, engine, type RankInput } from "./engine";
import { read } from "./graph";
import { type Evidence, type Trust, trustOf } from "./trust";

// The retrieval engine (docs §11). Per partition graph, cheapest path first:
//   1. exact: entity names/aliases/identifiers in the query, by range index
//   2. candidates: full-text over entity names and chunk text; vector kNN over chunks (skipped when
//      the query is only identifiers/names that resolved exactly)
//   3. bounded expansion: facts and claims of the seed entities, their RELATED_TO neighbours (1 hop),
//      and claims the matched chunks support
//   4. filter by status and by where personal sources apply; rank; attach evidence
// Ranking (the engine's R over similarity, graph proximity, evidence, importance and freshness), with
// exact identifier hits ranked first.

const MIN_SIMILARITY = () => Number(process.env.FLASHMEMORY_MIN_SIMILARITY) || 0.58;
const K_VECTOR = 30;
const MAX_SEEDS = 12;
const MAX_NEIGHBOURS = 20;
const MAX_CLAIMS = 200; // per graph, before ranking

export const CURRENT: ClaimStatus[] = ["ACTIVE", "DISPUTED", "UNVERIFIED"];
export const ALL: ClaimStatus[] = ["ACTIVE", "DISPUTED", "UNVERIFIED", "SUPERSEDED", "HISTORICAL", "RETRACTED", "PLANNED"];
/** What a search returns unless history is asked for: what holds now, and plans (labelled as plans). */
const SEARCHED: ClaimStatus[] = [...CURRENT, "PLANNED"];

// Questions about a kind of thing ("my projects", "which books", "what tools do we use") name no entity,
// so text search answers them with whatever sounds similar. The words map to the graph's entity types.
const TYPE_WORDS: [RegExp, string[]][] = [
  [/\b(projects?|initiatives?|campaigns?)\b/i, ["PROJECT"]],
  [/\b(products?|apps?)\b/i, ["PRODUCT"]],
  [/\b(people|persons?|contacts?|teammates?|colleagues?)\b/i, ["PERSON"]],
  [/\b(clients?|customers?|compan(y|ies)|vendors?|organi[sz]ations?)\b/i, ["ORGANIZATION"]],
  [/\b(books?|documents?|articles?|papers?)\b/i, ["DOCUMENT"]],
  [/\b(events?|meetups?|conferences?)\b/i, ["EVENT"]],
];
const TECH_WORDS = /\b(tech(nolog(y|ies))?|stacks?|tools?|frameworks?|librar(y|ies)|services?|infrastructure)\b/i;
const TECH_TYPES = ["TOOL", "SERVICE", "TECHNOLOGY", "COMPONENT"];
const MAX_TYPED = 12;
const PLAN_WORDS = /\b(plan(s|ned|ning)?|next|future|upcoming|roadmap|will|going to|proposed)\b/i;

export function askedTypes(text: string) {
  const things = [...new Set(TYPE_WORDS.filter(([re]) => re.test(text)).flatMap(([, t]) => t))];
  return { things, tech: TECH_WORDS.test(text) };
}

/** Whether the kind of thing is what the text is about ("which books have I researched"), rather than a
 * word in passing ("email the customer about ..."). */
export function mainlyAsksKind(text: string) {
  const terms = engine.terms(text);
  const kinds = terms.filter((t) => TECH_WORDS.test(t) || TYPE_WORDS.some(([re]) => re.test(t)));
  return kinds.length / terms.length >= 0.25;
}

export type Query = {
  text: string;
  vector: number[] | null; // null: lexical/exact only
  limit: number;
  history: boolean; // include superseded/historical claims
  contextKeys: string[] | null; // personal sources tied elsewhere are out of scope; null = no filter
  now?: number;
};

export type SourceRef = { sourceId: string; memoryId: string | null; title: string; quote: string | null; origin: string | null; current: boolean };
export type RankedClaim = {
  claimId: string;
  entity: { id: string; name: string; type: string };
  predicate: string;
  value: string;
  scope: string | null;
  status: ClaimStatus;
  /** How clearly the source states it (the extractor's rating). For how far to rely on it, see `trust`. */
  confidence: number;
  trust: Trust;
  importance: number;
  validFrom: string | null;
  validUntil: string | null;
  observedAt: string | null;
  supersedes: string[];
  supersededBy: string[];
  contradicts: string[];
  sources: SourceRef[];
  score: number;
  why: { S: number; G: number; C: number; I: number; T: number; exact: boolean; typed: boolean };
};
export type Passage = { chunkId: string; sourceId: string; memoryId: string | null; title: string; text: string; similarity: number; score: number; strong: boolean };
export type SeedEntity = { id: string; name: string; type: string; how: "exact" | "identifier" | "fulltext" };

type ClaimRow = {
  claimId: string;
  entityId: string;
  entityName: string;
  entityType: string;
  predicate: string;
  scopeKey: string | null;
  value: string;
  status: ClaimStatus;
  confidence: number;
  importance: number;
  validFrom: string | null;
  validUntil: string | null;
  observedAt: string | null;
  supersedes: string[];
  supersededBy: string[];
  contradicts: string[];
  support: { sourceId: string; memoryId: string | null; title: string; quote: string | null; context: string | null; status: string | null; origin: string | null; kind: string | null; observedAt: string | null; chunkId: string | null; d: number | null }[];
};

const inContext = (keys: string[] | null, context: string | null) => keys === null || context === null || keys.includes(context);

/** Full claim details with evidence; `d` is the cosine distance of each supporting chunk to the query. */
async function claimDetails(g: Graph, ids: string[], vector: number[] | null): Promise<ClaimRow[]> {
  if (!ids.length) return [];
  const dist = vector ? "vec.cosineDistance(k.embedding, vecf32($v))" : "null";
  return read<ClaimRow>(
    g,
    `MATCH (e:Entity)-[:HAS_FACT]->(f:Fact)-[:HAS_CLAIM]->(c:Claim) WHERE c.claim_id IN $ids
     OPTIONAL MATCH (c)-[s:SUPPORTED_BY]->(k:Chunk)-[:PART_OF]->(src:Source)
     WITH e, f, c, collect({sourceId: src.source_id, memoryId: src.memory_id, title: src.title, quote: s.quote,
                            context: src.context, status: src.status, origin: src.origin, kind: src.kind,
                            observedAt: src.observed_at, chunkId: k.chunk_id, d: ${dist}}) AS support
     RETURN c.claim_id AS claimId, e.entity_id AS entityId, e.canonical_name AS entityName, e.entity_type AS entityType,
            f.predicate AS predicate, f.scope_key AS scopeKey, c.value_text AS value, c.status AS status,
            c.confidence AS confidence, c.importance AS importance, c.valid_from AS validFrom, c.valid_until AS validUntil,
            c.observed_at AS observedAt, support,
            [(c)-[:SUPERSEDES]->(o:Claim) | o.claim_id] AS supersedes,
            [(o:Claim)-[:SUPERSEDES]->(c) | o.claim_id] AS supersededBy,
            [(c)-[:CONTRADICTS]-(o:Claim) | o.claim_id] AS contradicts`,
    { ids, v: vector }
  );
}

/** Claims about the best documented things of these types; with `tech`, things with a known stack come
 * first. A claim counts for its subject and for the thing it names ("... wrote <book>"). */
async function claimsAbout(g: Graph, types: string[], statuses: ClaimStatus[], tech: boolean) {
  type Row = { thing: string; id: string; tech: boolean };
  // Two reads joined here: FalkorDB returns no rows for `list + collect(...)` in one WITH.
  const [own, named] = await Promise.all([
    read<Row>(
      g,
      `MATCH (t:Entity) WHERE t.entity_type IN $types MATCH (t)-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim) WHERE c.status IN $st
       OPTIONAL MATCH (o:Entity {entity_id: c.object_entity_id})
       RETURN t.entity_id AS thing, c.claim_id AS id, coalesce(o.entity_type, '') IN $techTypes AS tech LIMIT 2000`,
      { types, st: statuses, techTypes: TECH_TYPES }
    ),
    read<Row>(
      g,
      `MATCH (t:Entity) WHERE t.entity_type IN $types MATCH (s:Entity)-[:RELATED_TO]->(t) MATCH (s)-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim)
       WHERE c.object_entity_id = t.entity_id AND c.status IN $st
       RETURN DISTINCT t.entity_id AS thing, c.claim_id AS id, false AS tech LIMIT 1000`,
      { types, st: statuses }
    ),
  ]);
  const by = new Map<string, Row[]>();
  for (const r of [...own, ...named]) by.set(r.thing, [...(by.get(r.thing) ?? []), r]);
  const hasStack = (rs: Row[]) => Number(tech && rs.some((r) => r.tech));
  return [...by.values()]
    .sort((x, y) => hasStack(y) - hasStack(x) || y.length - x.length)
    .slice(0, MAX_TYPED)
    .flat()
    .slice(0, MAX_CLAIMS);
}

/** Trust of each claim. Texts are read only for claims with several sources, to tell copies apart. */
async function trustFor(g: Graph, rows: { claimId: string; status: ClaimStatus; confidence: number; support: ClaimRow["support"] }[], now: number) {
  const several = rows.filter((r) => new Set(r.support.map((s) => s.sourceId)).size > 1);
  const ids = [...new Set(several.flatMap((r) => r.support.map((s) => s.chunkId)).filter((x): x is string => !!x))];
  const texts = new Map(
    ids.length ? (await read<{ id: string; text: string }>(g, "MATCH (k:Chunk) WHERE k.chunk_id IN $ids RETURN k.chunk_id AS id, k.text AS text", { ids })).map((t) => [t.id, t.text]) : []
  );
  return new Map(
    rows.map((r) => {
      const bySource = new Map<string, Evidence>();
      for (const s of r.support) {
        const prev = bySource.get(s.sourceId);
        const text = [prev?.text, s.chunkId && texts.get(s.chunkId)].filter(Boolean).join("\n") || null;
        bySource.set(s.sourceId, { origin: s.origin ?? null, kind: s.kind ?? null, quote: prev?.quote ?? s.quote ?? null, current: s.status !== "superseded", observedAt: s.observedAt ?? null, text });
      }
      return [r.claimId, trustOf([...bySource.values()], Number(r.confidence ?? 0), r.status, now)] as const;
    })
  );
}

/** Retrieval over one partition graph. */
export async function retrieveGraph(g: Graph, q: Query): Promise<{ claims: RankedClaim[]; passages: Passage[]; seeds: SeedEntity[]; mode: "exact" | "hybrid" }> {
  const now = q.now ?? Date.now();
  const statuses = q.history ? ALL.filter((s) => s !== "RETRACTED") : SEARCHED;
  const { names, identifiers } = engine.queryNames(q.text);

  // 1. exact entity resolution
  const exact = await read<{ id: string; name: string; type: string; nn: string }>(
    g,
    `MATCH (e:Entity) WHERE e.normalized_name IN $names
     RETURN e.entity_id AS id, e.canonical_name AS name, e.entity_type AS type, e.normalized_name AS nn
     UNION
     MATCH (a:Alias)-[:RESOLVES_TO]->(e:Entity) WHERE a.normalized_name IN $names
     RETURN e.entity_id AS id, e.canonical_name AS name, e.entity_type AS type, a.normalized_name AS nn`,
    { names }
  );
  const seeds = new Map<string, SeedEntity & { g: number }>();
  // Longer names first: "payments service" beats a stray "service".
  for (const e of exact.sort((a, b) => b.nn.length - a.nn.length).slice(0, MAX_SEEDS))
    if (!seeds.has(e.id)) seeds.set(e.id, { id: e.id, name: e.name, type: e.type, how: identifiers.includes(e.nn) ? "identifier" : "exact", g: 1 });

  // A question about a kind of thing, naming none in particular.
  const asked = askedTypes(q.text);
  const generic = (name: string) => askedTypes(name).things.length > 0 || TECH_WORDS.test(name); // an entity called "Project" is not a name
  const typed = (asked.things.length > 0 || asked.tech) && mainlyAsksKind(q.text) && ![...seeds.values()].some((s) => !generic(s.name));

  // An identifier-only or name-only query that resolved fully needs no vector search.
  const covered = engine.terms(q.text).every((t) => [...seeds.values()].some((s) => engine.terms(s.name).includes(t)));
  const mode: "exact" | "hybrid" = seeds.size > 0 && covered ? "exact" : "hybrid";

  // 2. candidates
  const ft = engine.fulltextQuery(q.text);
  if (ft && mode === "hybrid") {
    const fuzzy = await read<{ id: string; name: string; type: string; score: number }>(
      g,
      `CALL db.idx.fulltext.queryNodes('Entity', $q) YIELD node AS e, score
       RETURN e.entity_id AS id, e.canonical_name AS name, e.entity_type AS type, score ORDER BY score DESC LIMIT 8`,
      { q: ft }
    );
    for (const e of fuzzy) if (!seeds.has(e.id) && seeds.size < MAX_SEEDS) seeds.set(e.id, { ...e, how: "fulltext", g: 0.6 });
  }
  const chunkHits = new Map<string, number>(); // chunk id -> graph relevance
  if (q.vector && mode === "hybrid") {
    const v = await read<{ id: string; score: number }>(
      g,
      `CALL db.idx.vector.queryNodes('Chunk', 'embedding', $k, vecf32($v)) YIELD node, score
       RETURN node.chunk_id AS id, score`,
      { k: K_VECTOR, v: q.vector }
    );
    for (const r of v) if (1 - r.score >= MIN_SIMILARITY() - 0.08) chunkHits.set(r.id, 0.3);
  }
  if (ft) {
    const lex = await read<{ id: string }>(
      g,
      "CALL db.idx.fulltext.queryNodes('Chunk', $q) YIELD node, score RETURN node.chunk_id AS id ORDER BY score DESC LIMIT 20",
      { q: ft }
    );
    for (const r of lex) chunkHits.set(r.id, Math.max(chunkHits.get(r.id) ?? 0, 0.4));
  }
  // Relevance floor, as in memory search: a weak path (a full-text match on a common or stemmed word,
  // e.g. "use" ~ "uses") must also be close in meaning. Paths from exactly resolved entities are strong.
  const floor = MIN_SIMILARITY() - 0.08;
  const strongChunks = new Set<string>();
  const strongClaims = new Set<string>();
  // Chunks that mention a seed entity are about it.
  const seedIds = [...seeds.keys()];
  const exactIds = seedIds.filter((id) => seeds.get(id)!.how !== "fulltext");
  if (seedIds.length) {
    const m = await read<{ id: string; eid: string }>(
      g,
      "MATCH (k:Chunk)-[:MENTIONS]->(e:Entity) WHERE e.entity_id IN $ids RETURN k.chunk_id AS id, e.entity_id AS eid LIMIT 60",
      { ids: seedIds }
    );
    for (const r of m) {
      chunkHits.set(r.id, Math.max(chunkHits.get(r.id) ?? 0, seeds.get(r.eid)!.g * 0.9));
      if (seeds.get(r.eid)!.how !== "fulltext") strongChunks.add(r.id);
    }
  }

  // 3. bounded expansion
  const graphScore = new Map<string, number>(); // claim id -> G
  const bump = (id: string, v: number) => graphScore.set(id, Math.max(graphScore.get(id) ?? 0, v));
  if (seedIds.length) {
    const own = await read<{ id: string; eid: string }>(
      g,
      `MATCH (e:Entity)-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim) WHERE e.entity_id IN $ids AND c.status IN $st
       RETURN c.claim_id AS id, e.entity_id AS eid LIMIT ${MAX_CLAIMS}`,
      { ids: seedIds, st: statuses }
    );
    for (const r of own) {
      bump(r.id, seeds.get(r.eid)!.g);
      if (seeds.get(r.eid)!.how !== "fulltext") strongClaims.add(r.id);
    }
    // One hop, from exactly resolved entities only: bounded, and never from a guess.
    const near = exactIds.length
      ? await read<{ id: string }>(
          g,
          `MATCH (e:Entity)-[:RELATED_TO]-(n:Entity) WHERE e.entity_id IN $ids AND NOT n.entity_id IN $seeds
           RETURN DISTINCT n.entity_id AS id LIMIT ${MAX_NEIGHBOURS}`,
          { ids: exactIds, seeds: seedIds }
        )
      : [];
    if (near.length) {
      const hop = await read<{ id: string }>(
        g,
        `MATCH (e:Entity)-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim) WHERE e.entity_id IN $ids AND c.status IN $st
         RETURN c.claim_id AS id LIMIT ${MAX_CLAIMS}`,
        { ids: near.map((n) => n.id), st: statuses }
      );
      for (const r of hop) {
        bump(r.id, 0.5);
        strongClaims.add(r.id);
      }
    }
  }
  const typedClaims = new Set<string>();
  if (typed) {
    const rows = asked.things.length ? await claimsAbout(g, asked.things, statuses, asked.tech) : await read<{ id: string; tech: boolean }>(
      g,
      `MATCH (o:Entity) WHERE o.entity_type IN $techTypes MATCH (c:Claim {object_entity_id: o.entity_id}) WHERE c.status IN $st
       RETURN c.claim_id AS id, true AS tech ORDER BY c.importance DESC LIMIT 60`,
      { st: statuses, techTypes: TECH_TYPES }
    );
    for (const r of rows) {
      bump(r.id, asked.tech && !r.tech ? 0.6 : 0.9);
      strongClaims.add(r.id);
      typedClaims.add(r.id);
    }
  }
  if (chunkHits.size) {
    const via = await read<{ id: string; k: string }>(
      g,
      `MATCH (c:Claim)-[:SUPPORTED_BY]->(k:Chunk) WHERE k.chunk_id IN $ids AND c.status IN $st
       RETURN DISTINCT c.claim_id AS id, k.chunk_id AS k LIMIT ${MAX_CLAIMS}`,
      { ids: [...chunkHits.keys()], st: statuses }
    );
    for (const r of via) bump(r.id, Math.min(0.5, chunkHits.get(r.k) ?? 0.3));
  }

  // 4. details, filter, rank
  const qTerms = [...new Set(engine.terms(q.text))];
  const kept: { r: ClaimRow; support: ClaimRow["support"]; input: RankInput }[] = [];
  const details = await claimDetails(g, [...graphScore.keys()], q.vector);
  for (const r of details) r.support = r.support.filter((s) => s.sourceId && inContext(q.contextKeys, s.context ?? null));
  const trust = await trustFor(g, details, now);
  for (const r of details) {
    const support = r.support;
    if (!support.length) continue; // only supported by personal sources tied to another place
    const ds = support.map((s) => s.d).filter((d): d is number => typeof d === "number");
    const similarity = ds.length
      ? 1 - Math.min(...ds)
      : engine.jaccard(qTerms, engine.terms(`${r.entityName} ${r.predicate.replace(/_/g, " ")} ${r.value}`));
    if (q.vector && !strongClaims.has(r.claimId) && similarity < floor) continue;
    kept.push({
      r,
      support,
      input: {
        similarity,
        graph: graphScore.get(r.claimId) ?? 0,
        // Trust already counts independent sources; the engine's own bonus for the number of sources is
        // held constant (it cannot tell copies apart).
        confidence: trust.get(r.claimId)!.score,
        supportCount: 10,
        importance: Number(r.importance ?? 5),
        status: r.status,
        observedAt: trust.get(r.claimId)!.lastConfirmed ?? r.observedAt,
        now,
      },
    });
  }
  const ranked = kept.length ? engine.rankMany(kept.map((k) => k.input)) : [];
  const claims: RankedClaim[] = kept.map(({ r, support }, i) => {
    const parts = ranked[i];
    const seed = seeds.get(r.entityId);
    const bySource = new Map<string, SourceRef>();
    for (const s of support)
      if (!bySource.has(s.sourceId) || (!bySource.get(s.sourceId)!.quote && s.quote))
        bySource.set(s.sourceId, { sourceId: s.sourceId, memoryId: s.memoryId ?? null, title: s.title, quote: s.quote ?? null, origin: s.origin ?? null, current: s.status !== "superseded" });
    return {
      claimId: r.claimId,
      entity: { id: r.entityId, name: r.entityName, type: r.entityType },
      predicate: r.predicate,
      value: r.value,
      scope: r.scopeKey || null,
      status: r.status,
      confidence: Number(r.confidence ?? 0),
      trust: trust.get(r.claimId)!,
      importance: Number(r.importance ?? 5),
      validFrom: r.validFrom ?? null,
      validUntil: r.validUntil ?? null,
      observedAt: r.observedAt ?? null,
      supersedes: r.supersedes ?? [],
      supersededBy: r.supersededBy ?? [],
      contradicts: [...new Set(r.contradicts ?? [])],
      sources: [...bySource.values()],
      score: parts.score - (r.status === "PLANNED" && !PLAN_WORDS.test(q.text) ? 0.1 : 0),
      why: { S: parts.S, G: parts.G, C: parts.C, I: parts.I, T: parts.T, exact: seed?.how === "identifier", typed: typedClaims.has(r.claimId) },
    };
  });
  // Exact identifiers override semantic ranking (docs §8.4).
  claims.sort((a, b) => Number(b.why.exact) - Number(a.why.exact) || Number(b.why.typed) - Number(a.why.typed) || b.score - a.score || a.claimId.localeCompare(b.claimId));

  // Passages: the source text behind the hits, for questions the claims don't fully answer.
  let passages: Passage[] = [];
  if (chunkHits.size) {
    const dist = q.vector ? "vec.cosineDistance(k.embedding, vecf32($v))" : "null";
    const rows = await read<{ chunkId: string; text: string; sourceId: string; memoryId: string | null; title: string; context: string | null; status: string | null; d: number | null }>(
      g,
      `MATCH (k:Chunk)-[:PART_OF]->(s:Source) WHERE k.chunk_id IN $ids
       RETURN k.chunk_id AS chunkId, k.text AS text, s.source_id AS sourceId, s.memory_id AS memoryId, s.title AS title,
              s.context AS context, s.status AS status, ${dist} AS d`,
      { ids: [...chunkHits.keys()], v: q.vector }
    );
    passages = rows
      .filter((r) => inContext(q.contextKeys, r.context ?? null) && (q.history || r.status !== "superseded"))
      .map((r) => {
        const similarity = typeof r.d === "number" ? 1 - r.d : engine.jaccard(qTerms, engine.terms(r.text));
        return { chunkId: r.chunkId, sourceId: r.sourceId, memoryId: r.memoryId ?? null, title: r.title, text: r.text, similarity, score: 0.45 * similarity + 0.2 * (chunkHits.get(r.chunkId) ?? 0), strong: strongChunks.has(r.chunkId) };
      })
      .filter((p) => strongChunks.has(p.chunkId) || (q.vector ? p.similarity >= floor : true))
      .sort((a, b) => b.score - a.score);
  }
  return {
    claims: claims.slice(0, q.limit),
    passages: passages.slice(0, q.limit),
    seeds: [...seeds.values()].map(({ g: _g, ...s }) => s),
    mode,
  };
}

/** Everything about one entity: aliases, every fact with its full claim timeline, and neighbours. */
export async function entityDetail(g: Graph, entityId: string) {
  const e = await read<{ id: string; name: string; type: string; aliases: string[] }>(
    g,
    `MATCH (e:Entity {entity_id: $id})
     RETURN e.entity_id AS id, e.canonical_name AS name, e.entity_type AS type, [(e)<-[:RESOLVES_TO]-(a:Alias) | a.name] AS aliases`,
    { id: entityId }
  );
  if (!e[0]) return null;
  const claimIds = await read<{ id: string }>(
    g,
    "MATCH (e:Entity {entity_id: $id})-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim) RETURN c.claim_id AS id",
    { id: entityId }
  );
  const rows = await claimDetails(g, claimIds.map((c) => c.id), null);
  const trust = await trustFor(g, rows, Date.now());
  const claims = rows.map((r) => ({ ...stripClaim(r), trust: trust.get(r.claimId)! }));
  const relations = await read<{ direction: string; predicate: string; id: string; name: string; type: string; claimId: string }>(
    g,
    `MATCH (e:Entity {entity_id: $id})-[r:RELATED_TO]->(n:Entity)
     RETURN 'out' AS direction, r.predicate AS predicate, n.entity_id AS id, n.canonical_name AS name, n.entity_type AS type, r.claim_id AS claimId
     UNION
     MATCH (e:Entity {entity_id: $id})<-[r:RELATED_TO]-(n:Entity)
     RETURN 'in' AS direction, r.predicate AS predicate, n.entity_id AS id, n.canonical_name AS name, n.entity_type AS type, r.claim_id AS claimId`,
    { id: entityId }
  );
  const mentions = await read<{ sourceId: string; memoryId: string | null; title: string }>(
    g,
    `MATCH (s:Source)<-[:PART_OF]-(:Chunk)-[:MENTIONS]->(e:Entity {entity_id: $id})
     RETURN DISTINCT s.source_id AS sourceId, s.memory_id AS memoryId, s.title AS title LIMIT 50`,
    { id: entityId }
  );
  return { ...e[0], aliases: e[0].aliases ?? [], claims, facts: factsOfEntity(claims), relations, mentionedIn: mentions };
}

/** The full timeline of the fact a claim belongs to: every value it has had, oldest first. */
export async function claimHistory(g: Graph, claimId: string) {
  const f = await read<{ factId: string }>(g, "MATCH (f:Fact)-[:HAS_CLAIM]->(c:Claim {claim_id: $id}) RETURN f.fact_id AS factId", { id: claimId });
  if (!f[0]) return null;
  const ids = await read<{ id: string }>(g, "MATCH (f:Fact {fact_id: $id})-[:HAS_CLAIM]->(c:Claim) RETURN c.claim_id AS id", { id: f[0].factId });
  const claims = engine.timelineOrder((await claimDetails(g, ids.map((x) => x.id), null)).map(stripClaim));
  const head = claims[0];
  return {
    factId: f[0].factId,
    entity: head ? { id: head.entityId, name: head.entityName, type: head.entityType } : null,
    predicate: head?.predicate,
    scope: head?.scopeKey || null,
    current: claims.filter((c) => c.status === "ACTIVE" || c.status === "DISPUTED").map((c) => c.claimId),
    timeline: claims,
  };
}

const stripClaim = (r: ClaimRow) => ({
  ...r,
  contradicts: [...new Set(r.contradicts ?? [])],
  support: r.support.filter((s) => s.sourceId).map(({ d: _d, chunkId: _c, ...s }) => s),
});

export type EntitySummary = { id: string; name: string; type: string; claims: number; current: number; disputed: number; replaced: number; mentions: number };

/** Entities of one partition graph for browsing: the ones with the most knowledge first. `q` matches
 * a part of the name, `type` an entity type. Also the count of entities per type, for filters. */
export async function listEntities(g: Graph, o: { q?: string; type?: string; limit: number; offset: number }) {
  const q = o.q ? o.q.trim().toLowerCase().slice(0, 100) : null;
  const type = o.type || null;
  const where = "($q IS NULL OR e.normalized_name CONTAINS $q) AND ($type IS NULL OR e.entity_type = $type)";
  const entities = await read<EntitySummary>(
    g,
    `MATCH (e:Entity) WHERE ${where}
     OPTIONAL MATCH (e)-[:HAS_FACT]->(:Fact)-[:HAS_CLAIM]->(c:Claim)
     WITH e, count(c) AS claims,
          sum(CASE WHEN c.status IN ['ACTIVE', 'DISPUTED', 'UNVERIFIED'] THEN 1 ELSE 0 END) AS current,
          sum(CASE WHEN c.status = 'DISPUTED' THEN 1 ELSE 0 END) AS disputed,
          sum(CASE WHEN c.status IN ['SUPERSEDED', 'HISTORICAL'] THEN 1 ELSE 0 END) AS replaced
     OPTIONAL MATCH (k:Chunk)-[:MENTIONS]->(e)
     WITH e, claims, current, disputed, replaced, count(DISTINCT k) AS mentions
     RETURN e.entity_id AS id, e.canonical_name AS name, e.entity_type AS type, claims, current, disputed, replaced, mentions
     ORDER BY claims DESC, mentions DESC, name SKIP $offset LIMIT $limit`,
    { q, type, offset: o.offset, limit: o.limit }
  );
  const types = await read<{ type: string; n: number }>(
    g,
    "MATCH (e:Entity) WHERE ($q IS NULL OR e.normalized_name CONTAINS $q) RETURN e.entity_type AS type, count(e) AS n ORDER BY n DESC",
    { q }
  );
  const total = await read<{ n: number }>(g, `MATCH (e:Entity) WHERE ${where} RETURN count(e) AS n`, { q, type });
  return { entities, types, total: total[0]?.n ?? 0 };
}

/** An entity's claims grouped into facts (one property, e.g. "owned by" in "EMEA"), each with its
 * values oldest first: what it is now, what it used to be, and what conflicts. */
export function factsOfEntity<C extends ReturnType<typeof stripClaim>>(claims: C[]) {
  const byFact = new Map<string, C[]>();
  for (const c of claims) {
    const k = `${c.predicate}\u0000${c.scopeKey ?? ""}`;
    byFact.set(k, [...(byFact.get(k) ?? []), c]);
  }
  return [...byFact.values()]
    .map((cs) => {
      const timeline = engine.timelineOrder(cs);
      const open = timeline.filter((c) => c.status === "ACTIVE" || c.status === "DISPUTED" || c.status === "UNVERIFIED");
      return {
        predicate: cs[0].predicate,
        scope: cs[0].scopeKey || null,
        current: open.map((c) => c.claimId),
        disputed: open.some((c) => c.status === "DISPUTED"),
        timeline,
      };
    })
    .sort((a, b) => Number(b.disputed) - Number(a.disputed) || b.timeline.length - a.timeline.length || a.predicate.localeCompare(b.predicate));
}

export type GraphNode = EntitySummary & { degree: number };
export type GraphEdge = { source: string; target: string; kind: "relation" | "together"; predicate: string | null; status: string | null; weight: number };

/** A drawable picture of one partition graph: the entities with the most knowledge (up to `limit`),
 * the relations between them that hold now (a claim whose value is another entity), and, where
 * `together` is set, "mentioned together" links between entities named in the same source. */
export async function graphView(g: Graph, o: { limit: number; together: boolean }) {
  const { entities, total } = await listEntities(g, { limit: o.limit, offset: 0 });
  const ids = entities.map((e) => e.id);
  const relations = ids.length
    ? await read<{ source: string; target: string; predicate: string; status: string | null }>(
        g,
        `MATCH (a:Entity)-[r:RELATED_TO]->(b:Entity) WHERE a.entity_id IN $ids AND b.entity_id IN $ids
         OPTIONAL MATCH (c:Claim {claim_id: r.claim_id})
         RETURN a.entity_id AS source, b.entity_id AS target, r.predicate AS predicate, c.status AS status`,
        { ids }
      )
    : [];
  const edges: GraphEdge[] = relations
    .filter((r) => r.status === null || CURRENT.includes(r.status as ClaimStatus))
    .map((r) => ({ ...r, kind: "relation" as const, weight: 1 }));
  if (o.together && ids.length) {
    const linked = new Set(edges.map((e) => [e.source, e.target].sort().join(" ")));
    const pairs = await read<{ a: string; b: string; n: number }>(
      g,
      `MATCH (a:Entity)<-[:MENTIONS]-(:Chunk)-[:PART_OF]->(s:Source)<-[:PART_OF]-(:Chunk)-[:MENTIONS]->(b:Entity)
       WHERE a.entity_id IN $ids AND b.entity_id IN $ids AND a.entity_id < b.entity_id
       RETURN a.entity_id AS a, b.entity_id AS b, count(DISTINCT s) AS n ORDER BY n DESC LIMIT 400`,
      { ids }
    );
    for (const p of pairs)
      if (!linked.has([p.a, p.b].sort().join(" "))) edges.push({ source: p.a, target: p.b, kind: "together", predicate: null, status: null, weight: p.n });
  }
  const degree = new Map<string, number>();
  for (const e of edges) for (const id of [e.source, e.target]) degree.set(id, (degree.get(id) ?? 0) + 1);
  const nodes: GraphNode[] = entities.map((e) => ({ ...e, degree: degree.get(e.id) ?? 0 }));
  return { nodes, edges, total, truncated: total > entities.length };
}

/** `holds`: something else this source states is still current. */
export type SourceState = { sourceId: string; entity: string; predicate: string; scope: string | null; value: string; status: ClaimStatus; now: string[]; holds: boolean };

/** Facts these sources state that do not hold now: replaced, from an earlier stage, or only planned.
 * A source that also states the current value ("moved from A to B") is up to date and left out. */
export async function sourceStates(g: Graph, sourceIds: string[]): Promise<SourceState[]> {
  if (!sourceIds.length) return [];
  const rows = await read<Omit<SourceState, "now" | "holds"> & { open: { value: string; status: string; sources: string[] }[] }>(
    g,
    `MATCH (src:Source) WHERE src.source_id IN $ids
     MATCH (src)<-[:PART_OF]-(k:Chunk)<-[:SUPPORTED_BY]-(c:Claim) WHERE c.status IN ['SUPERSEDED', 'HISTORICAL', 'PLANNED']
     MATCH (e:Entity)-[:HAS_FACT]->(f:Fact)-[:HAS_CLAIM]->(c)
     WITH DISTINCT src, e, f, c
     OPTIONAL MATCH (f)-[:HAS_CLAIM]->(o:Claim) WHERE o.status IN ['ACTIVE', 'DISPUTED']
     OPTIONAL MATCH (o)-[s:SUPPORTED_BY]->(:Chunk)
     WITH src, e, f, c, o, collect(DISTINCT s.source_id) AS by
     RETURN src.source_id AS sourceId, e.canonical_name AS entity, f.predicate AS predicate, f.scope_key AS scope, c.value_text AS value,
            c.status AS status, collect({value: o.value_text, status: o.status, sources: by}) AS open`,
    { ids: sourceIds }
  );
  const holds = new Set(
    rows.length
      ? (
          await read<{ id: string }>(
            g,
            `MATCH (src:Source) WHERE src.source_id IN $ids
             MATCH (src)<-[:PART_OF]-(:Chunk)<-[:SUPPORTED_BY]-(c:Claim) WHERE c.status IN ['ACTIVE', 'DISPUTED']
             RETURN DISTINCT src.source_id AS id`,
            { ids: [...new Set(rows.map((r) => r.sourceId))] }
          )
        ).map((r) => r.id)
      : []
  );
  return rows
    .map(({ open, ...r }) => ({ ...r, scope: r.scope || null, open: open.filter((o) => o.value) }))
    .filter((r) => !r.open.some((o) => o.sources.includes(r.sourceId)))
    .map(({ open, ...r }) => ({ ...r, now: open.map((o) => o.value), holds: holds.has(r.sourceId) }));
}
