import "../env"; // old XGMEM_* setting names still work
import type { PoolClient } from "pg";
import { pool } from "../db";
import { embed } from "../embed";
import { chat, extractionEnabled, extractionModel, mayCall, pauseCalls, RateLimited } from "../llm";
import { engine, engineError, type Extraction, type SourceInfo } from "./engine";
import { dropGraph, graph, graphEnabled, toVector } from "./graph";
import { appliedEvent, claimsOfSource, entityCandidates, factsOf, forgetSources, knownPredicates, applyPlan } from "./store";

// Drains kg_events into FalkorDB. At-least-once: an event may be applied twice (a crash after the graph
// write, before the ledger update) and that is harmless, because applying is idempotent.
// Ordering: only the oldest unfinished event of a space is eligible, so each graph sees its events in
// commit order, one at a time; different spaces are processed in parallel (several instances are safe,
// claims use SKIP LOCKED). ponytail: Postgres is the queue here; swap in SQS FIFO (message group =
// space) when ingestion volume outgrows polling.

const MAX_ATTEMPTS = 5;
const LEASE_MINUTES = 10;

type Event = { id: string; space_id: string; source_id: string; type: "ingest" | "forget"; attempts: number };

async function claim(): Promise<Event | undefined> {
  const { rows } = await pool.query(
    `UPDATE kg_events SET status = 'processing', attempts = attempts + 1, lease_until = now() + make_interval(mins => $1)
      WHERE id = (
        SELECT e.id FROM kg_events e
         WHERE (e.status = 'pending' OR (e.status = 'processing' AND e.lease_until < now()))
           AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= now())
           AND e.id = (SELECT min(h.id) FROM kg_events h WHERE h.space_id = e.space_id AND h.status IN ('pending', 'processing'))
         ORDER BY e.id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, space_id, source_id, type, attempts`,
    [LEASE_MINUTES]
  );
  return rows[0];
}

/** Marks the event done and bumps the partition revision. Only if we still hold it: a rebuild may have
 * skipped it meanwhile. */
async function finish(e: Event, status: "applied" | "skipped", detail?: object) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const r = await c.query("UPDATE kg_partitions SET revision = revision + 1 WHERE space_id = $1 RETURNING revision", [e.space_id]);
    await c.query(
      `UPDATE kg_events SET status = $2, applied_at = now(), lease_until = NULL, error = NULL, revision = $3
        WHERE id = $1 AND status = 'processing'`,
      [e.id, status, r.rows[0]?.revision ?? null]
    );
    if (detail)
      await c.query(
        `INSERT INTO audit_logs (organization_id, user_id, action, target_id, detail)
         SELECT organization_id, NULL, 'knowledge.apply', $2, $3 FROM memory_spaces WHERE id = $1`,
        [e.space_id, e.source_id, JSON.stringify({ event: e.id, ...detail })]
      );
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** Not this event's fault (LLM budget, provider 429): back in the queue without using an attempt. */
const release = (e: Event, afterMs: number, why: string) =>
  pool.query(
    `UPDATE kg_events SET status = 'pending', attempts = attempts - 1, lease_until = NULL, error = $2,
       next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1 AND status = 'processing'`,
    [e.id, why, Math.ceil(afterMs / 1000)]
  );

/** A transaction marked as the knowledge worker, so RLS lets it see sources without a user. */
async function asWorker<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.kg_worker', 'on', true)");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const loadSource = (id: string) =>
  asWorker(async (c) => {
    const { rows } = await c.query(
      `SELECT id, memory_id, supersedes_id, title, content, content_hash, kind, context, origin, observed_at, extraction
         FROM kg_sources WHERE id = $1`,
      [id]
    );
    return rows[0];
  });

const saveExtraction = (id: string, x: Extraction) =>
  asWorker((c) => c.query("UPDATE kg_sources SET extraction = $2, extraction_model = $3 WHERE id = $1", [id, JSON.stringify(x), x.model]));

/** Processes one event. Returns false when there was nothing to do or the LLM budget says to wait. */
export async function runKnowledgeOnce(): Promise<boolean> {
  const e = await claim();
  if (!e) return false;
  try {
    const part = (await pool.query("SELECT graph_name FROM kg_partitions WHERE space_id = $1", [e.space_id])).rows[0];
    const spaceAlive = (await pool.query("SELECT 1 FROM memory_spaces WHERE id = $1", [e.space_id])).rows.length > 0;
    if (!part || !spaceAlive) {
      await finish(e, "skipped");
      return true;
    }
    const g = await graph(part.graph_name);

    if (e.type === "forget") {
      const r = await forgetSources(g, [e.source_id]);
      await finish(e, "applied", { type: "forget", claimsDeleted: r.claims });
      return true;
    }

    const s = await loadSource(e.source_id);
    if (!s) {
      await finish(e, "skipped"); // forgotten before it was processed
      return true;
    }
    if ((await appliedEvent(g, s.id)) === String(e.id)) {
      await finish(e, "applied"); // redelivery of an event already in the graph
      return true;
    }

    // The engine chunks the source and runs the lexical pass; the LLM calls are made here, with the
    // prompts it writes, and their replies go back to it for validation.
    const text = { title: s.title, content: s.content };
    const prepared = engine.prepare({ ...text, llm: false });
    let x: Extraction | null = s.extraction?.version === engine.extractionVersion() ? s.extraction : null;
    if (!x) {
      const useLlm = extractionEnabled();
      if (useLlm && !mayCall()) {
        await release(e, 15_000, "waiting for the LLM rate budget");
        return false;
      }
      const { prompts } = useLlm ? engine.prepare({ ...text, knownPredicates: await knownPredicates(g) }) : { prompts: [] };
      const replies: string[] = [];
      for (const p of prompts) replies.push(await chat(p.system, p.user)); // RateLimited propagates: retried
      const found = prompts.length ? engine.parse({ replies, chunks: prepared.chunks }) : { entities: [], claims: [] };
      x = { version: prepared.version, model: prompts.length ? extractionModel() : null, ...found, mentions: prepared.mentions };
      await saveExtraction(s.id, x);
    }

    const chunks = await Promise.all(
      prepared.chunks.map(async (c) => ({
        chunkId: engine.chunkId(s.id, c.idx),
        idx: c.idx,
        text: c.text,
        embedding: toVector(await embed(`${s.title}\n${c.text}`, "passage")),
      }))
    );
    const source: SourceInfo = {
      sourceId: s.id,
      memoryId: s.memory_id,
      title: s.title,
      kind: s.kind,
      context: s.context,
      origin: s.origin,
      observedAt: new Date(s.observed_at).toISOString(),
      supersedesId: s.supersedes_id,
      contentHash: s.content_hash,
    };
    const candidates = await entityCandidates(
      g,
      engine.lookupNames(x),
      x.entities.map((en) => en.name)
    );
    const existing = engine
      .resolveEntities({ extraction: x, candidates })
      .filter((en) => !en.isNew)
      .map((en) => en.entityId);
    const p = engine.plan({
      source,
      chunks,
      extraction: x,
      candidates,
      facts: await factsOf(g, existing),
      revisedClaims: s.supersedes_id ? await claimsOfSource(g, s.supersedes_id) : [],
    });
    await applyPlan(g, p, String(e.id));
    const actions: Record<string, number> = {};
    for (const d of p.decisions) actions[d.action] = (actions[d.action] ?? 0) + 1;
    await finish(e, "applied", { type: "ingest", model: x.model, entities: p.entities.length, claims: p.claims.length, actions });
  } catch (err) {
    if (err instanceof RateLimited) {
      pauseCalls(err.retryAfterMs);
      console.warn(`knowledge: ${err.message}; extraction paused`);
      await release(e, err.retryAfterMs, err.message);
      return false;
    }
    const dead = e.attempts >= MAX_ATTEMPTS;
    console.error(`knowledge: event ${e.id} attempt ${e.attempts} failed:`, (err as Error).message);
    await pool.query(
      `UPDATE kg_events SET status = $2, error = $3, lease_until = NULL, next_attempt_at = now() + make_interval(secs => $4)
        WHERE id = $1 AND status = 'processing'`,
      [e.id, dead ? "dead" : "pending", String((err as Error).message).slice(0, 500), 30 * 2 ** e.attempts]
    );
  }
  return true;
}

/** Drops graphs of deleted spaces (a deleted project or organization) and forgets their events. */
export async function sweepPartitions() {
  const { rows } = await pool.query(
    "SELECT space_id, graph_name FROM kg_partitions p WHERE NOT EXISTS (SELECT 1 FROM memory_spaces s WHERE s.id = p.space_id)"
  );
  for (const r of rows) {
    await dropGraph(r.graph_name);
    await pool.query("DELETE FROM kg_events WHERE space_id = $1", [r.space_id]);
    await pool.query("DELETE FROM kg_partitions WHERE space_id = $1", [r.space_id]);
  }
  return rows.length;
}

let timer: NodeJS.Timeout | undefined;

export function startKnowledgeWorker() {
  if (!graphEnabled()) {
    if (!process.env.FLASHMEMORY_FALKORDB_URL) console.log("knowledge: graph off (set FLASHMEMORY_FALKORDB_URL to enable)");
    else console.warn(`knowledge: graph off: ${engineError()}`);
    return;
  }
  console.log("knowledge: building the knowledge graph in FalkorDB");
  const tick = async () => {
    try {
      await sweepPartitions();
      while (await runKnowledgeOnce()) {}
    } catch (e) {
      console.error("knowledge worker:", e);
    }
    timer = setTimeout(tick, 5_000);
    timer.unref();
  };
  timer = setTimeout(tick, 3_000);
  timer.unref();
}
export const stopKnowledgeWorker = () => clearTimeout(timer);
