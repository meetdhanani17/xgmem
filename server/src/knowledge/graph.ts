import "../env"; // old XGMEM_* setting names still work
import { FalkorDB, type Graph } from "falkordb";
import type { PoolClient } from "pg";
import { engineAvailable } from "./engine";

// FalkorDB access: the graph-serving projection of the knowledge layer. One graph per memory
// space (partition), named by the server from the space id. The routing registry lives in Postgres
// (kg_partitions), so a space can later be placed on another FalkorDB endpoint without the callers
// knowing. Off unless FLASHMEMORY_FALKORDB_URL is set and the knowledge engine (engine.ts) is installed.

export const graphEnabled = () => Boolean(process.env.FLASHMEMORY_FALKORDB_URL) && engineAvailable();

/** The embedding dimension (bge-small-en-v1.5). The vector index must match the model exactly. */
export const EMBED_DIM = 384;

/** Server-generated graph name for a space. Never built from client or model input. */
export function graphNameFor(spaceId: string): string {
  const hex = spaceId.toLowerCase().replace(/-/g, "");
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error("invalid space id for a graph name");
  return `xg_${hex}`;
}

let client: Promise<FalkorDB> | undefined;

function connect(): Promise<FalkorDB> {
  if (!graphEnabled()) throw new Error("Knowledge graph is not configured (FLASHMEMORY_FALKORDB_URL)");
  return (client ??= FalkorDB.connect({ url: process.env.FLASHMEMORY_FALKORDB_URL }).catch((e) => {
    client = undefined; // retry on the next call
    throw e;
  }));
}

export async function closeGraph() {
  const c = client;
  client = undefined;
  if (c) await (await c).close().catch(() => {});
}

// ---------- schema ----------

// Only the indexes the tested query plans use (docs §9): exact lookups by id/key/name, full-text
// over names and chunk text, and one vector index over chunks. Claims and entities are not embedded.
const SCHEMA = [
  "CREATE INDEX FOR (s:Source) ON (s.source_id)",
  "CREATE INDEX FOR (c:Chunk) ON (c.chunk_id)",
  "CREATE INDEX FOR (c:Chunk) ON (c.source_id)",
  "CREATE INDEX FOR (e:Entity) ON (e.entity_id)",
  "CREATE INDEX FOR (e:Entity) ON (e.normalized_name)",
  "CREATE INDEX FOR (e:Entity) ON (e.canonical_key)",
  "CREATE INDEX FOR (a:Alias) ON (a.normalized_name)",
  "CREATE INDEX FOR (a:Alias) ON (a.alias_id)",
  "CREATE INDEX FOR (f:Fact) ON (f.fact_id)",
  "CREATE INDEX FOR (f:Fact) ON (f.predicate)",
  "CREATE INDEX FOR (c:Claim) ON (c.claim_id)",
  "CREATE INDEX FOR (c:Claim) ON (c.status)",
  "CREATE FULLTEXT INDEX FOR (e:Entity) ON (e.canonical_name, e.aliases_text)",
  "CREATE FULLTEXT INDEX FOR (c:Chunk) ON (c.text)",
  // ponytail: HNSW parameters are the documented starting point, not tuned; benchmark before changing.
  `CREATE VECTOR INDEX FOR (c:Chunk) ON (c.embedding) OPTIONS {dimension: ${EMBED_DIM}, similarityFunction: 'cosine', M: 16, efConstruction: 200, efRuntime: 10}`,
];

const ready = new Set<string>();

async function ensureSchema(g: Graph) {
  if (ready.has(g.name)) return;
  for (const q of SCHEMA) {
    try {
      await g.query(q);
    } catch (e) {
      if (!/already indexed/i.test((e as Error).message)) throw e;
    }
  }
  ready.add(g.name);
}

// ---------- partitions ----------

export type Partition = { spaceId: string; graphName: string; revision: number };

/** The partition of a space, registered on first use. Runs inside the caller's transaction. */
export async function partitionFor(c: PoolClient, spaceId: string): Promise<Partition> {
  const name = graphNameFor(spaceId);
  const { rows } = await c.query(
    `INSERT INTO kg_partitions (space_id, graph_name) VALUES ($1, $2)
     ON CONFLICT (space_id) DO UPDATE SET space_id = EXCLUDED.space_id
     RETURNING space_id, graph_name, revision`,
    [spaceId, name]
  );
  return { spaceId: rows[0].space_id, graphName: rows[0].graph_name, revision: Number(rows[0].revision) };
}

/** A graph handle with its schema in place. */
export async function graph(graphName: string): Promise<Graph> {
  if (!/^xg_[0-9a-f]{32}$/.test(graphName)) throw new Error("invalid graph name");
  const g = (await connect()).selectGraph(graphName);
  await ensureSchema(g);
  return g;
}

/** Whether a graph exists on the server (without creating it). */
export async function graphExists(graphName: string): Promise<boolean> {
  return (await (await connect()).list()).includes(graphName);
}

export async function dropGraph(graphName: string) {
  if (!/^xg_[0-9a-f]{32}$/.test(graphName)) throw new Error("invalid graph name");
  ready.delete(graphName);
  if (await graphExists(graphName)) await (await connect()).selectGraph(graphName).delete();
}

/** Typed read (replica-safe) and write helpers. Parameters only: no value is ever spliced into Cypher. */
export async function read<T = Record<string, unknown>>(g: Graph, cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  return ((await g.roQuery<T>(cypher, { params: params as never })).data ?? []) as T[];
}
export async function write<T = Record<string, unknown>>(g: Graph, cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
  return ((await g.query<T>(cypher, { params: params as never })).data ?? []) as T[];
}

/** pgvector literal "[0.1,...]" (embed.ts output) to a number array for vecf32(). */
export const toVector = (pg: string): number[] => JSON.parse(pg);
