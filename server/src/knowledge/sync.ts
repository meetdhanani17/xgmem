import "../env"; // old XGMEM_* setting names still work
import type { PoolClient } from "pg";
import { pool } from "../db";
import { extractionEnabled } from "../llm";
import { engine } from "./engine";
import { graphEnabled, partitionFor } from "./graph";

// Daily knowledge graph sync. New and changed memories reach the graph within seconds through the
// outbox (ledger.ts); this job repairs everything that path cannot, across every space of every
// organization:
//   1. backfill: active memories with no graph source (saved before the graph was on, or while it
//      was off), oldest first;
//   2. re-extract: current sources extracted without an LLM (no API key at the time) once one is
//      configured, or by an older extractor version;
//   3. retry: events that gave up after their retries ("dead"), e.g. during a provider outage.
// Only current memory versions are backfilled: replaying superseded versions out of order would mark
// their values as conflicts. A full history rebuild of one space is /v1/knowledge/rebuild.
// Each run is capped (FLASHMEMORY_GRAPH_SYNC_MAX sources), so the LLM cost of a run is bounded; the rest
// waits for the next run. One instance runs it at a time (advisory lock).

const HOURS = () => Number(process.env.FLASHMEMORY_GRAPH_SYNC_HOURS ?? 24); // 0 = off
const MAX = () => Math.max(1, Number(process.env.FLASHMEMORY_GRAPH_SYNC_MAX) || 1000);
const LOCK = 727_001; // pg_try_advisory_lock key for this job

export type SyncResult = { backfilled: number; reextracted: number; retried: number; skipped?: "locked" | "graph off" };

/** As the knowledge worker (RLS lets it read every space), in one transaction. */
async function asWorker<T>(c: PoolClient, fn: () => Promise<T>): Promise<T> {
  await c.query("BEGIN");
  try {
    await c.query("SELECT set_config('app.kg_worker', 'on', true)");
    const out = await fn();
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** One sync run; `spaces` limits it to those spaces (all when left out). */
export async function syncGraph(o: { spaces?: string[] } = {}): Promise<SyncResult> {
  if (!graphEnabled()) return { backfilled: 0, reextracted: 0, retried: 0, skipped: "graph off" };
  const c = await pool.connect();
  try {
    if (!(await c.query("SELECT pg_try_advisory_lock($1) AS ok", [LOCK])).rows[0].ok)
      return { backfilled: 0, reextracted: 0, retried: 0, skipped: "locked" };
    const run = (await c.query("INSERT INTO kg_sync_runs DEFAULT VALUES RETURNING id")).rows[0].id;
    try {
      const r = await asWorker(c, async () => {
        const max = MAX();
        const only = o.spaces?.length ? o.spaces : null; // $n::uuid[] IS NULL = every space
        // 1. backfill
        const missing = await c.query(
          `SELECT m.id, m.space_id FROM memories m JOIN memory_spaces s ON s.id = m.space_id
            WHERE m.status = 'active' AND NOT EXISTS (SELECT 1 FROM kg_sources k WHERE k.id = m.id)
              AND ($2::uuid[] IS NULL OR m.space_id = ANY($2::uuid[]))
            ORDER BY m.created_at LIMIT $1`,
          [max, only]
        );
        for (const space of new Set(missing.rows.map((m) => m.space_id as string))) await partitionFor(c, space);
        const added = missing.rows.length
          ? await c.query(
              `INSERT INTO kg_sources (id, space_id, memory_id, supersedes_id, title, content, content_hash, kind, context, origin, created_by, observed_at, created_at)
               SELECT m.id, m.space_id, m.id, m.supersedes_id, m.title, m.content,
                      encode(sha256(convert_to(m.title || E'\\n' || m.content, 'UTF8')), 'hex'), -- = ledger.contentHash
                      m.kind, m.context, m.origin, m.created_by, m.created_at, m.created_at
                 FROM memories m WHERE m.id = ANY($1::uuid[]) ORDER BY m.created_at
               ON CONFLICT DO NOTHING
               RETURNING id, space_id`,
              [missing.rows.map((m) => m.id)]
            )
          : { rows: [] as { id: string; space_id: string }[] };
        // 2. re-extract: current sources (active memory versions and documents) with nothing queued
        const left = max - added.rows.length;
        const stale = left
          ? await c.query(
              `UPDATE kg_sources SET extraction = NULL, extraction_model = NULL
                WHERE id IN (
                  SELECT k.id FROM kg_sources k LEFT JOIN memories m ON m.id = k.memory_id
                   WHERE (k.memory_id IS NULL OR m.status = 'active')
                     AND k.extraction IS NOT NULL
                     AND (($1 AND k.extraction_model IS NULL) OR coalesce((k.extraction->>'version')::int, 0) <> $2)
                     AND NOT EXISTS (SELECT 1 FROM kg_events e WHERE e.source_id = k.id AND e.status IN ('pending', 'processing'))
                     AND ($4::uuid[] IS NULL OR k.space_id = ANY($4::uuid[]))
                   ORDER BY k.created_at LIMIT $3)
                RETURNING id, space_id`,
              [extractionEnabled(), engine.extractionVersion(), left, only]
            )
          : { rows: [] as { id: string; space_id: string }[] };
        const queue = [...added.rows, ...stale.rows];
        if (queue.length)
          await c.query(
            `INSERT INTO kg_events (space_id, source_id, type)
             SELECT s, src, 'ingest' FROM unnest($1::uuid[], $2::uuid[]) WITH ORDINALITY AS t(s, src, i) ORDER BY i`,
            [queue.map((q) => q.space_id), queue.map((q) => q.id)]
          );
        // 3. retry
        const retried = await c.query(
          `UPDATE kg_events SET status = 'pending', attempts = 0, error = NULL, next_attempt_at = NULL, lease_until = NULL
            WHERE status = 'dead' AND EXISTS (SELECT 1 FROM memory_spaces s WHERE s.id = kg_events.space_id)
              AND ($1::uuid[] IS NULL OR space_id = ANY($1::uuid[]))`,
          [only]
        );
        return { backfilled: added.rows.length, reextracted: stale.rows.length, retried: retried.rowCount ?? 0 };
      });
      await c.query("UPDATE kg_sync_runs SET finished_at = now(), backfilled = $2, reextracted = $3, retried = $4 WHERE id = $1", [
        run,
        r.backfilled,
        r.reextracted,
        r.retried,
      ]);
      return r;
    } catch (e) {
      await c.query("UPDATE kg_sync_runs SET finished_at = now(), error = $2 WHERE id = $1", [run, String((e as Error).message).slice(0, 500)]);
      throw e;
    } finally {
      await c.query("SELECT pg_advisory_unlock($1)", [LOCK]);
    }
  } finally {
    c.release();
  }
}

/** The latest finished run, for the status endpoint. */
export async function lastSync() {
  const { rows } = await pool.query(
    "SELECT started_at, finished_at, backfilled, reextracted, retried, error FROM kg_sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1"
  );
  return rows[0] ?? null;
}

let timer: NodeJS.Timeout | undefined;

/** Runs the sync 5 minutes after start, then every FLASHMEMORY_GRAPH_SYNC_HOURS (default 24; 0 = off). */
export function startGraphSync() {
  const hours = HOURS();
  if (!graphEnabled() || !(hours > 0)) return;
  const tick = async () => {
    try {
      const r = await syncGraph();
      if (!r.skipped) console.log(`knowledge sync: ${r.backfilled} memories added, ${r.reextracted} re-extracted, ${r.retried} retried`);
    } catch (e) {
      console.error("knowledge sync:", e);
    }
    timer = setTimeout(tick, hours * 3_600_000);
    timer.unref();
  };
  timer = setTimeout(tick, 5 * 60_000);
  timer.unref();
  console.log(`knowledge: graph sync every ${hours} h (first run in 5 min)`);
}
export const stopGraphSync = () => clearTimeout(timer);
