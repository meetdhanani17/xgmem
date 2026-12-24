import "../env"; // old XGMEM_* setting names still work
import fs from "node:fs";
import path from "node:path";

// The knowledge engine: memory extraction, reconciliation and ranking. It is a separate, compiled
// component (a Node.js addon), not part of this repository: put the .node file in server/engine/
// or point FLASHMEMORY_ENGINE at it. Without it the knowledge graph stays off and memories work as before.
//
// Structured values cross into the addon as JSON text (faster than per-field N-API conversion).

export type ClaimStatus = "ACTIVE" | "SUPERSEDED" | "DISPUTED" | "RETRACTED" | "HISTORICAL" | "UNVERIFIED" | "PLANNED";
export type EntityType = string;

export type SourceChunk = { idx: number; text: string };
export type Mention = { name: string; type: EntityType; chunks: number[] };
export type ExtractedEntity = { name: string; type: EntityType; aliases: string[] };
export type ExtractedClaim = {
  subject: string;
  predicate: string;
  object: string;
  objectIsEntity: boolean;
  scope: string | null;
  cardinality: "one" | "many";
  validFrom: string | null;
  change: boolean;
  state?: "planned" | "past"; // left out = true now
  confidence: number;
  importance: number;
  evidence: string | null;
  chunk: number;
};
/** What the extractor found in one source; stored in kg_sources.extraction and replayed on rebuild. */
export type Extraction = {
  version: number;
  model: string | null; // null = lexical pass only
  entities: ExtractedEntity[];
  claims: ExtractedClaim[];
  mentions: Mention[];
};

export type SourceInfo = {
  sourceId: string;
  memoryId: string | null;
  title: string;
  kind: string;
  context: string | null;
  origin: string | null;
  observedAt: string; // ISO; when FlashMemory learned it (from the ledger, so rebuilds are identical)
  supersedesId: string | null; // the source this one revises (previous memory version)
  contentHash: string;
};
export type EntityCandidate = { entityId: string; canonicalName: string; normalizedName: string; entityType: string; aliases: string[] };
export type ExistingClaim = {
  claimId: string;
  valueText: string;
  valueNorm: string;
  status: ClaimStatus;
  validFrom: string | null;
  confidence: number;
  sourceIds: string[];
};
export type ExistingFact = { factId: string; entityId: string; predicate: string; scopeKey: string; cardinality: "one" | "many"; claims: ExistingClaim[] };
export type ResolvedEntity = {
  entityId: string;
  canonicalName: string;
  normalizedName: string;
  canonicalKey: string;
  entityType: string;
  isNew: boolean;
  how: "exact" | "fuzzy" | "new";
  aliases: string[];
};
export type ChunkInput = { chunkId: string; idx: number; text: string; embedding: number[] | null };

/** The graph writes for one source. */
export type Plan = {
  source: SourceInfo;
  chunks: ChunkInput[];
  entities: ResolvedEntity[];
  mentions: { chunkId: string; entityId: string }[];
  facts: { factId: string; entityId: string; predicate: string; scopeKey: string; cardinality: "one" | "many" }[];
  claims: {
    claimId: string;
    factId: string;
    valueText: string;
    valueNorm: string;
    objectEntityId: string | null;
    confidence: number;
    importance: number;
    validFrom: string | null;
    observedAt: string;
  }[];
  supports: { claimId: string; chunkId: string; sourceId: string; quote: string | null; confidence: number }[];
  statuses: { claimId: string; status: ClaimStatus; validUntil: string | null; reason: string | null }[];
  supersedes: { from: string; to: string }[];
  contradicts: { a: string; b: string }[];
  relations: { from: string; to: string; predicate: string; claimId: string }[];
  decisions: { claimId: string; action: "create" | "reinforce" | "supersede" | "dispute" | "historical" | "planned" | "revised" }[];
};

export type RankInput = {
  similarity: number;
  graph: number;
  confidence: number;
  supportCount: number;
  importance: number;
  status: ClaimStatus;
  observedAt: string | null;
  now: number;
};
export type Ranked = { score: number; S: number; G: number; C: number; I: number; T: number };

type Native = {
  extractionVersion(): number;
  prepareJson(json: string): string;
  parseJson(json: string): string;
  lookupNamesJson(json: string): string[];
  resolveEntitiesJson(json: string): string;
  planJson(json: string): string;
  chunkId(sourceId: string, idx: number): string;
  stableId(prefix: string, parts: string[]): string;
  normalizeName(s: string): string;
  terms(s: string): string[];
  jaccard(a: string[], b: string[]): number;
  fulltextQuery(s: string, max?: number): string | null | undefined;
  queryNamesJson(text: string): string;
  rankJson(json: string): string;
  timelineOrderJson(json: string): number[];
};

function engineFile() {
  if (process.env.FLASHMEMORY_ENGINE) return path.resolve(process.env.FLASHMEMORY_ENGINE);
  let libc = "";
  if (process.platform === "linux") {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
    libc = report?.header?.glibcVersionRuntime ? "-gnu" : "-musl";
  }
  const at = (name: string) => path.join(__dirname, "..", "..", "engine", `${name}.${process.platform}-${process.arch}${libc}.node`);
  // Builds up to v0.2.0 are named xgmem-engine.*
  return !fs.existsSync(at("flashmemory-engine")) && fs.existsSync(at("xgmem-engine")) ? at("xgmem-engine") : at("flashmemory-engine");
}

let native: Native | null | undefined;
let loadError = "";

function load(): Native | null {
  if (native !== undefined) return native;
  const file = engineFile();
  try {
    if (!fs.existsSync(file)) throw new Error(`not found at ${file}`);
    native = require(file) as Native;
  } catch (e) {
    native = null;
    loadError = (e as Error).message;
  }
  return native;
}

/** Whether the compiled engine is installed and loads. */
export const engineAvailable = () => load() !== null;
/** Why it is not, for the startup log. */
export const engineError = () => (load() ? "" : `knowledge engine ${loadError}; set FLASHMEMORY_ENGINE or put the .node file in server/engine/`);

function n(): Native {
  const e = load();
  if (!e) throw new Error(engineError());
  return e;
}
const call =
  <I, O>(f: (x: Native) => (json: string) => string) =>
  (x: I): O =>
    JSON.parse(f(n())(JSON.stringify(x))) as O;

export const engine = {
  /** Stored extractions of another version are redone. */
  extractionVersion: () => n().extractionVersion(),
  /** Chunks the source, runs the lexical pass, and writes the LLM calls (none when `llm` is false). */
  prepare: call<
    { title: string; content: string; knownPredicates?: string[]; llm?: boolean },
    { version: number; chunks: SourceChunk[]; mentions: Mention[]; prompts: { system: string; user: string }[] }
  >((x) => x.prepareJson),
  /** Validates the model's replies (one per prompt) against the source. */
  parse: call<{ replies: string[]; chunks: SourceChunk[] }, { entities: ExtractedEntity[]; claims: ExtractedClaim[] }>((x) => x.parseJson),
  /** Normalized names the resolver looks up: every extracted entity, alias and identifier. */
  lookupNames: (ex: Extraction) => n().lookupNamesJson(JSON.stringify(ex)),
  resolveEntities: call<{ extraction: Extraction; candidates: EntityCandidate[] }, ResolvedEntity[]>((x) => x.resolveEntitiesJson),
  /** Plans the graph writes for one source (deterministic, idempotent). */
  plan(args: {
    source: SourceInfo;
    chunks: ChunkInput[];
    extraction: Extraction;
    candidates: EntityCandidate[];
    facts: ExistingFact[];
    revisedClaims?: ExistingClaim[];
  }): Plan {
    const { chunks, ...rest } = args;
    const p = JSON.parse(n().planJson(JSON.stringify({ ...rest, chunks: chunks.map(({ chunkId, idx }) => ({ chunkId, idx })) })));
    return { ...p, source: args.source, chunks };
  },
  chunkId: (sourceId: string, idx: number) => n().chunkId(sourceId, idx),
  stableId: (prefix: string, ...parts: string[]) => n().stableId(prefix, parts),
  normalizeName: (s: string) => n().normalizeName(s),
  terms: (s: string) => n().terms(s),
  jaccard: (a: string[], b: string[]) => n().jaccard(a, b),
  /** A RediSearch-safe full-text query: plain terms OR-ed, no operators from user text. */
  fulltextQuery: (s: string, max = 12) => n().fulltextQuery(s, max) ?? null,
  /** Candidate names in a query: identifiers, and 1-4 word n-grams (normalized). */
  queryNames: (text: string) => JSON.parse(n().queryNamesJson(text)) as { names: string[]; identifiers: string[] },
  /** The ranking score and its parts (similarity, graph, evidence, importance, freshness), for each input. */
  rankMany: call<RankInput[], Ranked[]>((x) => x.rankJson),
  /** Oldest value first. */
  timelineOrder<T extends { claimId: string; supersedes: string[]; validFrom: string | null; observedAt: string | null }>(claims: T[]): T[] {
    const items = claims.map(({ claimId, supersedes, validFrom, observedAt }) => ({ claimId, supersedes, validFrom, observedAt }));
    return n()
      .timelineOrderJson(JSON.stringify(items))
      .map((i) => claims[i]);
  },
};
