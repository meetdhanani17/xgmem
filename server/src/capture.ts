import { z } from "zod";
import { audit, type Ctx, pool, tx, withUser } from "./db";
import { embedMemory } from "./embed";
import { type Extracted, extractionEnabled, extractionModel, extractMemories, RateLimited } from "./llm";
import { clean, normalizeRemote, spaces, writeChunks } from "./memories";
import { redact, stripPrivate } from "./redact";

// Automatic capture. Agent plugins post each finished turn of a session here (prompt + final reply,
// no tool output). A worker extracts memories once the session ends or goes quiet, saves them as
// 'pending' for review (or 'active' at or above XGMEM_AUTO_APPROVE_CONFIDENCE), and deletes the captured text.

const IDLE_MINUTES = () => Number(process.env.XGMEM_CAPTURE_IDLE_MINUTES ?? 30);
const MIN_CONFIDENCE = () => Number(process.env.XGMEM_EXTRACT_MIN_CONFIDENCE ?? 0.6);
/** Extracted memories at or above this confidence skip the inbox. Unset or empty = review everything. */
const AUTO_APPROVE = () => Number(process.env.XGMEM_AUTO_APPROVE_CONFIDENCE || Infinity);
const DUPLICATE_SIMILARITY = 0.9; // cosine; at or above this an extracted memory is a duplicate
const MAX_TRANSCRIPT_CHARS = 120_000; // sent to the LLM; the newest part wins
const MAX_ATTEMPTS = 3;
/** Extraction calls per minute from this process (LLM providers rate-limit; free models tightly). */
const PER_MINUTE = () => Number(process.env.XGMEM_EXTRACT_PER_MINUTE) || 10;

// ponytail: per process; with several server instances the provider limit is shared, so divide
// XGMEM_EXTRACT_PER_MINUTE by the instance count (a 429 still pauses each instance that gets one).
const recentCalls: number[] = [];
let pausedUntil = 0;

/** Whether an extraction call may start now: not paused by a 429, and under the per-minute budget. */
function mayCall() {
  const now = Date.now();
  while (recentCalls.length && recentCalls[0] < now - 60_000) recentCalls.shift();
  return now >= pausedUntil && recentCalls.length < PER_MINUTE();
}
/** For tests. */
export const resetRateLimit = () => {
  recentCalls.length = 0;
  pausedUntil = 0;
};

export const CaptureInput = z.object({
  sessionId: z.string().trim().min(1).max(200),
  agent: z.string().trim().min(1).max(50),
  repo: z.string().max(500).optional(),
  content: z.string().max(200_000).default(""),
  end: z.boolean().default(false),
});

export async function capture(ctx: Ctx, input: unknown) {
  if (!extractionEnabled()) return { enabled: false, reason: "Automatic capture is not configured on this server" };
  const a = CaptureInput.parse(input);
  const repo = a.repo ? normalizeRemote(a.repo) : null;
  return tx(async (c) => {
    let projectId: string | null = null;
    if (repo) {
      const { rows } = await c.query(
        `SELECT p.id, p.capture_enabled, pm.user_id IS NOT NULL AS member
           FROM repositories r JOIN projects p ON p.id = r.project_id
           LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $3
          WHERE r.organization_id = $1 AND r.remote = $2`,
        [ctx.orgId, repo, ctx.userId]
      );
      const p = rows[0];
      if (p && !p.capture_enabled) return { enabled: false, reason: "Automatic capture is turned off for this project" };
      if (p?.member) projectId = p.id;
    }
    const s = await c.query(
      `INSERT INTO capture_sessions (organization_id, user_id, session_key, agent, repo, project_id, ended)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (organization_id, user_id, agent, session_key) DO UPDATE SET
         last_chunk_at = now(),
         ended = capture_sessions.ended OR EXCLUDED.ended,
         repo = COALESCE(EXCLUDED.repo, capture_sessions.repo),
         project_id = COALESCE(EXCLUDED.project_id, capture_sessions.project_id),
         status = CASE WHEN capture_sessions.status IN ('done', 'failed') THEN 'open' ELSE capture_sessions.status END,
         attempts = CASE WHEN capture_sessions.status IN ('done', 'failed') THEN 0 ELSE capture_sessions.attempts END
       RETURNING id`,
      [ctx.orgId, ctx.userId, a.sessionId, a.agent, repo, projectId, a.end]
    );
    const text = redact(stripPrivate(a.content)).text.trim();
    if (text) await c.query("INSERT INTO capture_chunks (session_id, content) VALUES ($1, $2)", [s.rows[0].id, text]);
    return { enabled: true, accepted: text.length };
  });
}

/** Saves one extracted memory (pending, or active when confident enough), unless it duplicates
 * something already in the space. */
async function saveExtracted(ctx: Ctx, session: { project_id: string | null; agent: string; repo: string | null; session_key: string }, it: Extracted) {
  const { title, content } = clean(it.title, it.content);
  const vectors = await embedMemory(title, content);
  const vector = vectors[0];
  return withUser(ctx, async (c) => {
    const writable = await spaces(c, ctx, true);
    const project = session.project_id ? writable.find((s) => s.project_id === session.project_id) : undefined;
    // Never the organization space: org memory is curated by admins.
    const space = it.scope === "project" && project ? project : writable.find((s) => s.kind === "personal");
    if (!space) return null;
    // A personal memory from a session in a repo/project is about that place, unless it is a preference
    // or the model judged it general (scope "personal"): then it applies everywhere.
    const here = session.project_id ? `project:${session.project_id}` : session.repo ? `repo:${session.repo}` : null;
    const context = space.kind === "personal" && it.scope !== "personal" && it.kind !== "preference" ? here : null;
    const dup = await c.query(
      `SELECT 1 - (embedding <=> $1::vector) AS sim FROM memories
        WHERE space_id = $2 AND status IN ('active', 'pending') ORDER BY embedding <=> $1::vector LIMIT 1`,
      [vector, space.id]
    );
    if (dup.rows[0] && Number(dup.rows[0].sim) >= DUPLICATE_SIMILARITY) return null;
    // ponytail: near-duplicates that contradict an existing memory land in the inbox like any other; a
    // reviewer resolves them. Add contradiction detection if the inbox gets noisy.
    // The model rates its own confidence; auto-approval trusts that rating (no second check).
    const status = it.confidence >= AUTO_APPROVE() ? "active" : "pending";
    const { rows } = await c.query(
      `INSERT INTO memories (space_id, title, content, kind, origin, status, source_agent, source_repo, source_session, created_by, embedding, context)
       VALUES ($1, $2, $3, $4, 'AGENT_INFERRED', $10, $5, $6, $7, $8, $9, $11) RETURNING id`,
      [space.id, title, content, it.kind, session.agent, session.repo, session.session_key, ctx.userId, vector, status, context]
    );
    await writeChunks(c, rows[0].id, space.id, vectors);
    await audit(c, ctx, "memory.extract", rows[0].id, { space: space.id, status, confidence: it.confidence });
    return rows[0].id as string;
  });
}

/** Processes one due session. Returns false when there was nothing to do, or when the extraction
 * rate limit says to wait (the worker tries again on its next tick). */
export async function runOnce(): Promise<boolean> {
  if (!mayCall()) return false;
  const claim = await pool.query(
    `UPDATE capture_sessions SET status = 'processing', attempts = attempts + 1
      WHERE id = (SELECT id FROM capture_sessions
                   WHERE status = 'open' AND (ended OR last_chunk_at < now() - make_interval(mins => $1))
                     AND (next_attempt_at IS NULL OR next_attempt_at < now())
                   ORDER BY last_chunk_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`,
    [IDLE_MINUTES()]
  );
  const s = claim.rows[0];
  if (!s) return false;
  try {
    const chunks = (await pool.query("SELECT id, content FROM capture_chunks WHERE session_id = $1 ORDER BY id", [s.id])).rows;
    const maxId = chunks.at(-1)?.id ?? 0;
    const member = await pool.query("SELECT role FROM organization_members WHERE organization_id = $1 AND user_id = $2", [
      s.organization_id,
      s.user_id,
    ]);
    let saved = 0;
    let found = 0;
    if (chunks.length && member.rows[0]) {
      const transcript = chunks.map((x) => x.content).join("\n\n").slice(-MAX_TRANSCRIPT_CHARS);
      const ctx: Ctx = { userId: s.user_id, orgId: s.organization_id, role: member.rows[0].role };
      recentCalls.push(Date.now());
      const items = (await extractMemories(transcript)).filter((x) => x.confidence >= MIN_CONFIDENCE());
      found = items.length;
      for (const it of items) if (await saveExtracted(ctx, s, it)) saved++;
      await pool.query("INSERT INTO audit_logs (organization_id, user_id, action, target_id, detail) VALUES ($1, $2, 'capture.extract', $3, $4)", [
        s.organization_id,
        s.user_id,
        s.id,
        JSON.stringify({ model: extractionModel(), candidates: found, saved }),
      ]);
    }
    await pool.query("DELETE FROM capture_chunks WHERE session_id = $1 AND id <= $2", [s.id, maxId]);
    await pool.query(
      `UPDATE capture_sessions SET ended = false, attempts = 0, next_attempt_at = NULL, error = NULL,
         status = CASE WHEN EXISTS (SELECT 1 FROM capture_chunks WHERE session_id = $1) THEN 'open' ELSE 'done' END
       WHERE id = $1`,
      [s.id]
    );
  } catch (e) {
    if (e instanceof RateLimited) {
      // Not the session's fault: back in the queue as it was, and the whole worker waits.
      pausedUntil = Date.now() + e.retryAfterMs;
      console.warn(`capture: ${e.message}; extraction paused`);
      await pool.query(
        `UPDATE capture_sessions SET status = 'open', attempts = attempts - 1, error = $2,
           next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
        [s.id, e.message, e.retryAfterMs / 1000]
      );
      return false;
    }
    const failed = s.attempts >= MAX_ATTEMPTS;
    console.error(`capture: session ${s.id} attempt ${s.attempts} failed:`, (e as Error).message);
    // A session that keeps failing is dropped: captured text is not kept around indefinitely.
    if (failed) await pool.query("DELETE FROM capture_chunks WHERE session_id = $1", [s.id]);
    await pool.query(
      `UPDATE capture_sessions SET status = $2, error = $3, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`,
      [s.id, failed ? "failed" : "open", String((e as Error).message).slice(0, 500), 5 * s.attempts]
    );
  }
  return true;
}

let timer: NodeJS.Timeout | undefined;

/** Polls for due sessions in this process. Several instances are safe: claims use SKIP LOCKED. */
export function startWorker() {
  if (!extractionEnabled()) {
    console.log("capture: automatic extraction is off (set OPENROUTER_API_KEY to enable)");
    return;
  }
  console.log(`capture: extracting with ${extractionModel()}, sessions idle for ${IDLE_MINUTES()} min count as ended`);
  const tick = async () => {
    try {
      while (await runOnce()) {}
    } catch (e) {
      console.error("capture worker:", e);
    }
    timer = setTimeout(tick, 15_000);
  };
  timer = setTimeout(tick, 5_000);
  timer.unref();
}
export const stopWorker = () => clearTimeout(timer);
