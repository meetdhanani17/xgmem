import "../env"; // old XGMEM_* setting names still work
import { ForbiddenException, HttpException, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { audit, type Ctx, withUser } from "../db";
import { embed } from "../embed";
import { extractionEnabled } from "../llm";
import { clean, label, locationKeys, normalizeWhere, pick, resolveProject, type Space, spaces, targetSpace, Where } from "../memories";
import { dropGraph, graph, graphEnabled, graphExists, partitionFor, toVector } from "./graph";
import { recordSource } from "./ledger";
import { lastSync } from "./sync";
import { claimHistory, entityDetail, graphView, listEntities, type RankedClaim, retrieveGraph, sourceStates } from "./retrieve";
import { STALE_DAYS, ageDays, trustText } from "./trust";

// The knowledge API: hybrid graph retrieval, entity and claim history, document ingestion, status
// and rebuild. Authorization is the same as for memories: a caller reaches only the graphs of spaces
// xg_spaces() gives them, and graph names never come from the request.

const requireGraph = () => {
  if (!graphEnabled()) throw new HttpException("The knowledge graph is not enabled on this server (FLASHMEMORY_FALKORDB_URL)", 503);
};
const uuid = z.uuid();

export const KnowledgeSearchInput = Where.extend({
  query: z.string().trim().min(1).max(2000),
  scope: z.enum(["default", "personal", "organization", "workspace", "project", "all"]).default("default"),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  history: z
    .preprocess((v) => v === true || v === "true" || v === "1", z.boolean())
    .default(false)
    .describe("Also return superseded and historical claims."),
});

/** Graph partitions of these spaces that exist (a space with nothing ingested has none). */
async function partitionsOf(c: import("pg").PoolClient, ss: Space[]) {
  const { rows } = await c.query("SELECT space_id, graph_name, revision FROM kg_partitions WHERE space_id = ANY($1::uuid[])", [ss.map((s) => s.id)]);
  return rows as { space_id: string; graph_name: string; revision: string }[];
}

export async function search(ctx: Ctx, input: unknown, queryVector?: string) {
  requireGraph();
  const a = normalizeWhere(KnowledgeSearchInput.parse(input));
  const vector = toVector(queryVector ?? (await embed(a.query, "query")));
  const scoped = await withUser(ctx, async (c) => {
    const projectId = await resolveProject(c, ctx, a);
    const allowed = pick(await spaces(c, ctx), a.scope, projectId);
    const keys = a.scope === "all" ? null : await locationKeys(c, a, projectId);
    const parts = await partitionsOf(c, allowed);
    const pending = await c.query(
      "SELECT count(*)::int AS n FROM kg_events WHERE space_id = ANY($1::uuid[]) AND status IN ('pending', 'processing')",
      [allowed.map((s) => s.id)]
    );
    await audit(c, ctx, "knowledge.search", null, { scope: a.scope, spaces: allowed.map((s) => s.id) });
    return { allowed, keys, parts, pending: pending.rows[0].n as number };
  });
  const bySpace = new Map(scoped.allowed.map((s) => [s.id, s]));
  const results = await Promise.all(
    scoped.parts.map(async (p) => {
      if (!(await graphExists(p.graph_name))) return null;
      const r = await retrieveGraph(await graph(p.graph_name), { text: a.query, vector, limit: a.limit, history: a.history, contextKeys: scoped.keys });
      const space = label(bySpace.get(p.space_id)!);
      return { ...r, space, spaceId: p.space_id, revision: Number(p.revision) };
    })
  );
  const ok = results.filter((r): r is NonNullable<typeof r> => r !== null);
  const claims = ok
    .flatMap((r) => r.claims.map((c) => ({ ...c, space: r.space, spaceId: r.spaceId })))
    .sort((x, y) => Number(y.why.exact) - Number(x.why.exact) || Number(y.why.typed) - Number(x.why.typed) || y.score - x.score)
    .slice(0, a.limit);
  await addConfirmations(ctx, claims);
  const passages = ok
    .flatMap((r) => r.passages.map((p) => ({ ...p, space: r.space, spaceId: r.spaceId })))
    .sort((x, y) => y.score - x.score)
    .slice(0, a.limit);
  return {
    mode: ok.some((r) => r.mode === "hybrid") ? "hybrid" : ok.length ? "exact" : "none",
    claims,
    passages,
    entities: ok.flatMap((r) => r.seeds.map((s) => ({ ...s, space: r.space, spaceId: r.spaceId }))),
    revisions: Object.fromEntries(ok.map((r) => [r.spaceId, r.revision])),
    pending: scoped.pending, // events not yet in the graph: very recent memories may be missing
  };
}

/** A memory saved again without anything new is confirmed in Postgres only; count that as evidence of today. */
async function addConfirmations(ctx: Ctx, claims: RankedClaim[]) {
  const ids = [...new Set(claims.flatMap((c) => c.sources.filter((s) => s.current && s.memoryId).map((s) => s.memoryId!)))];
  if (!ids.length) return;
  const { rows } = await withUser(ctx, (c) => c.query("SELECT id, confirmed_at FROM memories WHERE id = ANY($1::uuid[]) AND confirmed_at IS NOT NULL", [ids]));
  const at = new Map(rows.map((r) => [r.id as string, new Date(r.confirmed_at).toISOString()]));
  for (const c of claims) {
    const last = [c.trust.lastConfirmed, ...c.sources.map((s) => (s.memoryId ? at.get(s.memoryId) : undefined))].filter((d): d is string => !!d).sort().at(-1) ?? null;
    c.trust = { ...c.trust, lastConfirmed: last, stale: last !== null && ageDays(last) > STALE_DAYS() };
  }
}

/** `outdated` / `planned`: nothing the memory states holds now. `notes` also covers single facts in it. */
export type MemoryState = { outdated: boolean; planned: boolean; notes: string[] };

/** What the graph knows about whether these memories still hold, by memory id. */
export async function memoryStates(ctx: Ctx, memoryIds: string[]): Promise<Map<string, MemoryState>> {
  const out = new Map<string, MemoryState>();
  if (!graphEnabled() || !memoryIds.length) return out;
  const parts = await withUser(ctx, async (c) => {
    const { rows } = await c.query(
      `SELECT p.graph_name, array_agg(m.id) AS ids FROM memories m JOIN kg_partitions p ON p.space_id = m.space_id WHERE m.id = ANY($1::uuid[]) GROUP BY 1`,
      [memoryIds]
    );
    return rows as { graph_name: string; ids: string[] }[];
  });
  await Promise.all(
    parts.map(async (p) => {
      if (!(await graphExists(p.graph_name))) return;
      for (const s of await sourceStates(await graph(p.graph_name), p.ids)) {
        const m = out.get(s.sourceId) ?? { outdated: false, planned: false, notes: [] };
        const what = `${s.entity} ${s.predicate.replace(/_/g, " ")}${s.scope ? ` (${s.scope})` : ""}`;
        const now = s.now.length ? `; now ${s.now.slice(0, 3).join(", ")}` : "";
        if (s.status === "PLANNED") {
          m.planned ||= !s.holds;
          m.notes.push(`plan, not current: ${what} ${s.value}${now}`);
        } else {
          m.outdated ||= !s.holds;
          m.notes.push(`outdated: ${what} was ${s.value}${now}`);
        }
        out.set(s.sourceId, { ...m, notes: m.notes.slice(0, 3) });
      }
    })
  );
  return out;
}

/** The partition of one readable space, or 404. */
async function readableGraph(ctx: Ctx, spaceId: unknown) {
  requireGraph();
  if (!uuid.safeParse(spaceId).success) throw new NotFoundException("Pass `space` (a space id from search results or /v1/spaces)");
  return withUser(ctx, async (c) => {
    const space = (await spaces(c, ctx)).find((s) => s.id === spaceId);
    if (!space) throw new NotFoundException("Space not found or not accessible");
    const part = (await partitionsOf(c, [space]))[0];
    if (!part || !(await graphExists(part.graph_name))) throw new NotFoundException("Nothing in the knowledge graph for this space yet");
    return { space, g: await graph(part.graph_name) };
  });
}

export async function entity(ctx: Ctx, entityId: string, spaceId: unknown) {
  const { space, g } = await readableGraph(ctx, spaceId);
  const e = await entityDetail(g, String(entityId).slice(0, 64));
  if (!e) throw new NotFoundException("Entity not found");
  return { ...e, space: label(space) };
}

const EntityListInput = z.object({
  space: z.uuid(),
  q: z.string().trim().max(100).optional(),
  type: z.string().trim().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

/** Entities of one space's graph, for browsing in the dashboard. Empty when nothing is in the graph yet. */
export async function entities(ctx: Ctx, input: unknown) {
  const a = EntityListInput.parse(input);
  try {
    const { space, g } = await readableGraph(ctx, a.space);
    return { space: label(space), ...(await listEntities(g, a)) };
  } catch (e) {
    if (e instanceof NotFoundException && /Nothing in the knowledge graph/.test(e.message)) return { space: null, entities: [], types: [], total: 0 };
    throw e;
  }
}

const GraphInput = z.object({
  space: z.uuid(),
  limit: z.coerce.number().int().min(1).max(300).default(150),
  together: z.preprocess((v) => v !== "false" && v !== false && v !== "0", z.boolean()).default(true),
});

/** Nodes and links of one space's graph, for the dashboard's picture. Empty when nothing is in it yet. */
export async function graphPicture(ctx: Ctx, input: unknown) {
  const a = GraphInput.parse(input);
  try {
    const { space, g } = await readableGraph(ctx, a.space);
    return { space: label(space), ...(await graphView(g, a)) };
  } catch (e) {
    if (e instanceof NotFoundException && /Nothing in the knowledge graph/.test(e.message)) return { space: null, nodes: [], edges: [], total: 0, truncated: false };
    throw e;
  }
}

export async function history(ctx: Ctx, claimId: string, spaceId: unknown) {
  const { space, g } = await readableGraph(ctx, spaceId);
  const h = await claimHistory(g, String(claimId).slice(0, 64));
  if (!h) throw new NotFoundException("Claim not found");
  return { ...h, space: label(space) };
}

/** The original text of a source, exactly as submitted (after secret redaction). */
export async function source(ctx: Ctx, sourceId: string) {
  if (!uuid.safeParse(sourceId).success) throw new NotFoundException("Source not found");
  return withUser(ctx, async (c) => {
    const { rows } = await c.query(
      `SELECT id, space_id, memory_id, supersedes_id, title, content, content_hash, kind, context, origin, observed_at, created_at, extraction_model
         FROM kg_sources WHERE id = $1 AND space_id IN (SELECT xg_spaces($2, $3, false))`,
      [sourceId, ctx.userId, ctx.orgId]
    );
    if (!rows[0]) throw new NotFoundException("Source not found");
    const space = (await spaces(c, ctx)).find((s) => s.id === rows[0].space_id)!;
    const events = await c.query("SELECT id, type, status, error, created_at, applied_at FROM kg_events WHERE source_id = $1 ORDER BY id", [sourceId]);
    const { space_id, ...s } = rows[0];
    return { ...s, space: label(space), events: events.rows };
  });
}

export const IngestInput = Where.extend({
  title: z.string().trim().min(1).max(300),
  content: z.string().trim().min(1).max(200_000).describe("The document text. Never secrets."),
  scope: z.enum(["personal", "organization", "workspace", "project"]).optional(),
  applies_to: z.enum(["everywhere", "this_workspace", "this_project"]).optional(),
  observed_at: z.iso.datetime({ offset: true }).optional().describe("When the document was written, if older than now."),
});

/** Adds a document (notes, a design doc, a book chapter) to the knowledge graph. Same content twice in
 * the same space is stored once. */
export async function ingest(ctx: Ctx, input: unknown) {
  requireGraph();
  const parsed = normalizeWhere(IngestInput.parse(input));
  const { title, content, redacted } = clean(parsed.title, parsed.content);
  return withUser(ctx, async (c) => {
    const { space, context } = await targetSpace(c, ctx, { ...parsed, kind: "document" });
    const r = await recordSource(c, {
      spaceId: space.id,
      title,
      content,
      kind: "document",
      context,
      origin: "USER_ASSERTED",
      createdBy: ctx.userId,
      observedAt: parsed.observed_at ?? null,
    });
    await audit(c, ctx, "knowledge.ingest", r!.sourceId, { space: space.id, duplicate: r!.duplicate, redacted });
    return { source_id: r!.sourceId, space: label(space), duplicate: r!.duplicate, redacted, status: r!.duplicate ? "already ingested" : "queued" };
  });
}

/** Queue and graph state of every space the caller can read. */
export async function status(ctx: Ctx) {
  if (!graphEnabled()) return { enabled: false, extraction: extractionEnabled(), spaces: [] };
  return withUser(ctx, async (c) => {
    const ss = await spaces(c, ctx);
    const { rows } = await c.query(
      `SELECT s.id, p.graph_name IS NOT NULL AS has_graph, coalesce(p.revision, 0) AS revision,
              count(*) FILTER (WHERE e.status IN ('pending', 'processing'))::int AS pending,
              count(*) FILTER (WHERE e.status = 'dead')::int AS dead,
              (SELECT count(*)::int FROM kg_sources k WHERE k.space_id = s.id) AS sources,
              (array_agg(e.error ORDER BY e.id DESC) FILTER (WHERE e.status = 'dead'))[1] AS last_error
         FROM unnest($1::uuid[]) AS s(id)
         LEFT JOIN kg_partitions p ON p.space_id = s.id
         LEFT JOIN kg_events e ON e.space_id = s.id
        GROUP BY s.id, p.graph_name, p.revision`,
      [ss.map((s) => s.id)]
    );
    const byId = new Map(ss.map((s) => [s.id, s]));
    // extraction: whether an LLM turns sources into facts; without one the graph holds only text and identifiers.
    return { enabled: true, extraction: extractionEnabled(), lastSync: await lastSync(), spaces: rows.map((r) => ({ ...r, revision: Number(r.revision), space: label(byId.get(r.id)!) })) };
  });
}

export const RebuildInput = z.object({
  space: z.uuid(),
  reextract: z.boolean().default(false).describe("Run the extractor again (LLM calls) instead of replaying stored extractions."),
});

/** Rebuilds a space's graph from the durable record: drops the graph, backfills sources for memories
 * that have none (e.g. saved before the graph was enabled), and replays every source in order.
 * Needs write access to the space. */
export async function rebuild(ctx: Ctx, input: unknown) {
  requireGraph();
  const a = RebuildInput.parse(input);
  return withUser(ctx, async (c) => {
    const space = (await spaces(c, ctx, true)).find((s) => s.id === a.space);
    if (!space) throw new ForbiddenException("Space not found or not writable");
    const part = await partitionFor(c, space.id);
    // ponytail: an event already being processed finishes into the new graph; replay of the same
    // sources right after makes that harmless (idempotent), though its order relative to them is not kept.
    await c.query("UPDATE kg_events SET status = 'skipped', lease_until = NULL WHERE space_id = $1 AND status IN ('pending', 'processing')", [space.id]);
    const backfill = await c.query(
      `INSERT INTO kg_sources (id, space_id, memory_id, supersedes_id, title, content, content_hash, kind, context, origin, created_by, observed_at, created_at)
       SELECT m.id, m.space_id, m.id, m.supersedes_id, m.title, m.content,
              encode(sha256(convert_to(m.title || E'\\n' || m.content, 'UTF8')), 'hex'), -- = ledger.contentHash
              m.kind, m.context, m.origin, m.created_by, m.created_at, m.created_at
         FROM memories m
        WHERE m.space_id = $1 AND m.status IN ('active', 'superseded') AND m.merged_into IS NULL
          AND NOT EXISTS (SELECT 1 FROM kg_sources k WHERE k.id = m.id)`,
      [space.id]
    );
    if (a.reextract) {
      await c.query("SELECT set_config('app.kg_worker', 'on', true)"); // only the worker flag may update sources
      await c.query("UPDATE kg_sources SET extraction = NULL, extraction_model = NULL WHERE space_id = $1", [space.id]);
      await c.query("SELECT set_config('app.kg_worker', '', true)");
    }
    const q = await c.query(
      `INSERT INTO kg_events (space_id, source_id, type)
       SELECT space_id, id, 'ingest' FROM kg_sources WHERE space_id = $1 ORDER BY observed_at, created_at, id
       RETURNING id`,
      [space.id]
    );
    await audit(c, ctx, "knowledge.rebuild", space.id, { backfilled: backfill.rowCount, queued: q.rowCount, reextract: a.reextract });
    // Before commit: the worker cannot see the replay events until then, so none lands in the old graph.
    // If the commit fails the graph is empty until the next rebuild; the durable record is untouched.
    await dropGraph(part.graphName);
    return { space: label(space), backfilled: backfill.rowCount ?? 0, queued: q.rowCount ?? 0 };
  });
}

/** Compact text of the top claims, for MCP tools and agent hooks. Status is always shown: a
 * disputed or superseded claim is never presented as plain fact. */
export function formatClaims(claims: (RankedClaim & { space: string; spaceId: string })[]) {
  return claims.map((c) => {
    const when = [c.validFrom && `from ${c.validFrom.slice(0, 10)}`, c.validUntil && `until ${c.validUntil.slice(0, 10)}`].filter(Boolean).join(" ");
    const flag = { ACTIVE: "", DISPUTED: " [DISPUTED: conflicting sources]", PLANNED: " [PLANNED: not current yet]" }[c.status as string] ?? ` [${c.status}]`;
    const src = c.sources
      .slice(0, 3)
      .map((s) => (s.memoryId ? `memory ${s.memoryId}` : `source ${s.sourceId}`) + (s.quote ? `: "${s.quote.slice(0, 160)}"` : ""))
      .join("; ");
    return `- ${c.entity.name} · ${c.predicate.replace(/_/g, " ")}${c.scope ? ` (${c.scope})` : ""}: ${c.value}${flag}${when ? ` (${when})` : ""}\n  claim ${c.claimId} in ${c.space} (space ${c.spaceId}), trust ${c.trust.level} (${trustText(c.trust, c.space === "personal")}); evidence: ${src || "none"}`;
  });
}
