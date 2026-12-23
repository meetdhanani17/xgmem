import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { graphEnabled, partitionFor } from "./graph";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

// The durable side of the knowledge layer (Postgres): original source text and the event outbox.
// record*() run inside the caller's transaction, next to the memory write they describe, so a
// memory change and its graph event commit or roll back together (transactional outbox).

export type SourceRecord = {
  spaceId: string;
  memoryId?: string | null; // a memory version: the source gets the memory's id
  supersedesId?: string | null; // the source this one revises
  title: string;
  content: string;
  kind: string;
  context?: string | null;
  origin?: string | null;
  createdBy?: string | null;
  observedAt?: string | null;
};

/** sha256 of title, newline, content. rebuild() computes the same in SQL for backfilled memories. */
export const contentHash = (title: string, content: string) => sha256(`${title}\n${content}`);

/** Stores a source and queues its ingestion. A document identical to one already in the space is
 * not stored twice: the existing source is returned with `duplicate: true`. No-op when the graph is off. */
export async function recordSource(c: PoolClient, s: SourceRecord): Promise<{ sourceId: string; duplicate: boolean } | null> {
  if (!graphEnabled()) return null;
  await partitionFor(c, s.spaceId);
  const hash = contentHash(s.title, s.content);
  const ins = await c.query(
    `INSERT INTO kg_sources (id, space_id, memory_id, supersedes_id, title, content, content_hash, kind, context, origin, created_by, observed_at)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $1, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()))
     ON CONFLICT (space_id, content_hash) WHERE memory_id IS NULL DO NOTHING
     RETURNING id`,
    [s.memoryId ?? null, s.spaceId, s.supersedesId ?? null, s.title, s.content, hash, s.kind, s.context ?? null, s.origin ?? null, s.createdBy ?? null, s.observedAt ?? null]
  );
  if (!ins.rows[0]) {
    const dup = await c.query("SELECT id FROM kg_sources WHERE space_id = $1 AND content_hash = $2 AND memory_id IS NULL", [s.spaceId, hash]);
    return { sourceId: dup.rows[0].id, duplicate: true };
  }
  const sourceId = ins.rows[0].id as string;
  await c.query("INSERT INTO kg_events (space_id, source_id, type) VALUES ($1, $2, 'ingest')", [s.spaceId, sourceId]);
  return { sourceId, duplicate: false };
}

/** Queues removal of forgotten sources from the graph. Their kg_sources rows are already gone
 * (deleted with the memory); the events carry only ids. */
export async function recordForget(c: PoolClient, items: { spaceId: string; sourceId: string }[]) {
  if (!graphEnabled() || !items.length) return;
  await c.query(
    `INSERT INTO kg_events (space_id, source_id, type)
     SELECT s, src, 'forget' FROM unnest($1::uuid[], $2::uuid[]) AS t(s, src)
      WHERE EXISTS (SELECT 1 FROM kg_partitions p WHERE p.space_id = t.s)`,
    [items.map((i) => i.spaceId), items.map((i) => i.sourceId)]
  );
}

/** Memory row -> source, for the hooks in memories.ts and capture.ts. */
export const memorySource = (m: {
  id: string;
  space_id: string;
  title: string;
  content: string;
  kind: string;
  context?: string | null;
  origin?: string | null;
  created_by?: string | null;
  supersedes_id?: string | null;
  created_at?: Date;
}): SourceRecord => ({
  spaceId: m.space_id,
  memoryId: m.id,
  supersedesId: m.supersedes_id ?? null,
  title: m.title,
  content: m.content,
  kind: m.kind,
  context: m.context ?? null,
  origin: m.origin ?? null,
  createdBy: m.created_by ?? null,
  observedAt: m.created_at?.toISOString() ?? null,
});

/** Hook for every memory write: queues the memory version for the graph once it is active. Same
 * transaction as the write. Pending (inbox) memories join when approved. */
export async function recordMemory(c: PoolClient, memoryId: string) {
  if (!graphEnabled()) return;
  const { rows } = await c.query(
    "SELECT id, space_id, title, content, kind, context, origin, created_by, supersedes_id, created_at, status FROM memories WHERE id = $1",
    [memoryId]
  );
  if (rows[0]?.status === "active") await recordSource(c, memorySource(rows[0]));
}
