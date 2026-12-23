import "./env"; // old XGMEM_* setting names still work
import { ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { z } from "zod";
import { audit, type Ctx, withUser } from "./db";
import { confirm, findDuplicate } from "./dedupe";
import { chunk, embed, embedMemory, rerank, rerankEnabled } from "./embed";
import { recordForget, recordMemory } from "./knowledge/ledger";
import { redact, stripPrivate } from "./redact";

// Generic kinds for any kind of team (engineering, marketing, sales, HR, support...). convention and
// gotcha are the original engineering kinds: still accepted and stored, no longer offered by default.
export const KINDS = ["note", "fact", "decision", "preference", "person", "task", "convention", "gotcha"] as const;
const KIND_HELP =
  "note: anything else. fact: something true about the work, a client, a product or a process. decision: a choice made and why. preference: how someone likes things done. person: who someone is and what they handle. task: something to do or follow up on.";
const id = z.uuid();

// Where the caller is working. A workspace groups the memories of one client, campaign, team,
// product or codebase (stored as a project). `repo` is a git remote URL; the server maps it to its
// workspace. Neither is trusted: membership of the resolved workspace is always checked.
export const Where = z.object({
  workspace: z.string().max(200).optional().describe("Workspace name or id: a client, campaign, team, product or codebase."),
  project: z.string().max(200).optional().describe("Older name for `workspace`; same meaning."),
  repo: z
    .string()
    .max(500)
    .optional()
    .describe("Coding agents only: git remote of the current repository (output of `git remote get-url origin`). Resolves its workspace."),
});

export const SaveInput = Where.extend({
  title: z.string().trim().min(1).max(200).describe("Short, specific title."),
  content: z.string().trim().min(1).max(20000).describe("The memory: specific facts, names, paths, reasons. Never secrets."),
  kind: z.enum(KINDS).default("note").describe(KIND_HELP),
  scope: z
    .enum(["personal", "organization", "workspace", "project"])
    .optional()
    .describe(
      "personal: only you. organization: everyone in the organization (needs an org admin). workspace: members of the current workspace. Default: personal for kind=preference; otherwise workspace when one is given or resolved, else personal."
    ),
  applies_to: z
    .enum(["everywhere", "this_workspace", "this_project"])
    .optional()
    .describe(
      "Personal memories only. everywhere: reusable know-how (your style, techniques, tools, preferences), shown in every workspace. this_workspace: about the current workspace only, never shown elsewhere. Default: everywhere for preferences or when no workspace is given, else this_workspace."
    ),
  origin: z
    .enum(["USER_ASSERTED", "REPOSITORY_VERIFIED", "AGENT_INFERRED"])
    .default("AGENT_INFERRED")
    .describe("USER_ASSERTED if the user stated it, REPOSITORY_VERIFIED if checked against the source (code, document, record), else AGENT_INFERRED."),
  agent: z.string().max(100).optional().describe("Agent name, e.g. codex or cursor."),
  keep_separate: z.boolean().default(false).describe("Normally a memory that says the same as an existing one updates it. true: store it as its own memory anyway."),
});

export const SearchInput = Where.extend({
  query: z.string().trim().min(1).max(2000),
  scope: z
    .enum(["default", "personal", "organization", "workspace", "project", "all"])
    .default("default")
    .describe("default: personal + organization + current workspace. workspace: the current workspace only. all: everything you can access, across workspaces."),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export const UpdateInput = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    content: z.string().trim().min(1).max(20000).optional(),
    kind: z.enum(KINDS).optional().describe(KIND_HELP),
  })
  .refine((a) => a.title || a.content || a.kind, "Give at least one of title, content, kind");

export type Space = { id: string; kind: "personal" | "organization" | "project"; project_id: string | null; project: string | null };
export const label = (s: Space) => (s.kind === "project" ? `workspace:${s.project}` : s.kind);

/** The newer names (workspace, this_workspace) mapped to the stored ones (project, this_project). */
export function normalizeWhere<T extends { workspace?: string; project?: string; scope?: string; applies_to?: string }>(a: T) {
  return {
    ...a,
    project: a.workspace ?? a.project,
    scope: a.scope === "workspace" ? "project" : a.scope,
    applies_to: a.applies_to === "this_workspace" ? "this_project" : a.applies_to,
  } as unknown as Omit<T, "scope" | "applies_to"> & {
    project?: string;
    scope: Exclude<T["scope"], "workspace">;
    applies_to: Exclude<T["applies_to"], "this_workspace">;
  };
}

/** github.com/org/repo from https, ssh and scp-style remotes, with credentials, port and .git dropped. */
export const normalizeRemote = (r: string) =>
  r
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^www\./, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/:\d+\//, "/")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");

/** Stores chunks 1..n of a memory (chunk 0 is memories.embedding). Same transaction as the memory row. */
export async function writeChunks(c: PoolClient, memoryId: string, spaceId: string, vectors: string[]) {
  if (vectors.length < 2) return;
  await c.query(
    `INSERT INTO memory_chunks (memory_id, space_id, idx, embedding)
     SELECT $1, $2, i, v::vector FROM unnest($3::text[]) WITH ORDINALITY AS t(v, i)`,
    [memoryId, spaceId, vectors.slice(1)]
  );
}

const notAccessible = () => new NotFoundException("Workspace not found or not accessible");

/** The project a remote is registered to. Exact match first; otherwise the same owner/repo path
 * under any host, if exactly one project has it: covers ssh host aliases (git@github-work:org/repo,
 * used for multiple GitHub accounts), mirrors and enterprise hostnames. */
async function projectOfRepo(c: PoolClient, ctx: Ctx, repo: string): Promise<string | null> {
  const remote = normalizeRemote(repo);
  const exact = await c.query("SELECT project_id FROM repositories WHERE organization_id = $1 AND remote = $2", [ctx.orgId, remote]);
  if (exact.rows[0]) return exact.rows[0].project_id;
  const path = remote.slice(remote.indexOf("/") + 1);
  if (!remote.includes("/") || !path.includes("/")) return null; // need at least owner/repo
  const byPath = await c.query(
    "SELECT DISTINCT project_id FROM repositories WHERE organization_id = $1 AND substr(remote, strpos(remote, '/') + 1) = $2",
    [ctx.orgId, path]
  );
  return byPath.rows.length === 1 ? byPath.rows[0].project_id : null;
}

/** For telling the agent and user that a repo is not mapped to a project (instead of failing silently). */
export const unregisteredRepoNotice = (repo: string) =>
  `Repository ${normalizeRemote(repo)} is not linked to any FlashMemory workspace, so workspace memories are not included and saves go to personal. Create the workspace with the create_workspace tool (org owner/admin), or link the repository on the dashboard under Workspaces.`;

export async function repoRegistered(ctx: Ctx, repo: string) {
  return withUser(ctx, async (c) => (await projectOfRepo(c, ctx, repo)) !== null);
}

export async function resolveProject(c: PoolClient, ctx: Ctx, w: z.infer<typeof Where>): Promise<string | null> {
  if (w.repo) {
    const id = await projectOfRepo(c, ctx, w.repo);
    if (id) return id;
  }
  const name = w.workspace ?? w.project;
  if (!name) return null; // unregistered repo: work without workspace context
  const r = await c.query("SELECT id FROM projects WHERE organization_id = $1 AND (name = $2 OR id::text = $2)", [ctx.orgId, name]);
  if (!r.rows[0]) throw notAccessible();
  return r.rows[0].id;
}

/** Context keys of where the agent is working: personal memories tied to any of them are in scope. */
export async function locationKeys(c: PoolClient, w: z.infer<typeof Where>, projectId: string | null): Promise<string[]> {
  const keys: string[] = [];
  if (w.repo) keys.push(`repo:${normalizeRemote(w.repo)}`);
  if (projectId) {
    keys.push(`project:${projectId}`);
    const r = await c.query("SELECT remote FROM repositories WHERE project_id = $1", [projectId]);
    for (const { remote } of r.rows) keys.push(`repo:${remote}`);
  }
  return [...new Set(keys)];
}

export async function spaces(c: PoolClient, ctx: Ctx, writable = false): Promise<Space[]> {
  const { rows } = await c.query(
    `SELECT s.id, s.kind, s.project_id, p.name AS project
       FROM memory_spaces s LEFT JOIN projects p ON p.id = s.project_id
      WHERE s.id IN (SELECT xg_spaces($1, $2, $3))
      ORDER BY s.kind, p.name`,
    [ctx.userId, ctx.orgId, writable]
  );
  return rows;
}

export function pick(all: Space[], scope: string, projectId: string | null): Space[] {
  const project = all.find((s) => s.project_id === projectId);
  // Resolved, but the caller is not a member. Same message as "doesn't exist".
  if (projectId && !project && (scope === "project" || scope === "default")) throw notAccessible();
  switch (scope) {
    case "all":
      return all;
    case "project":
      if (!project) throw new NotFoundException("No workspace given: pass `workspace` (or `repo`)");
      return [project];
    case "default":
      return all.filter((s) => s.kind !== "project" || s === project);
    default:
      return all.filter((s) => s.kind === scope);
  }
}

export async function listSpaces(ctx: Ctx) {
  return withUser(ctx, async (c) => {
    const all = await spaces(c, ctx);
    const counts = await c.query(
      "SELECT space_id, count(*)::int AS n FROM memories WHERE space_id = ANY($1::uuid[]) AND status = 'active' GROUP BY space_id",
      [all.map((s) => s.id)]
    );
    const n = new Map(counts.rows.map((r) => [r.space_id, r.n as number]));
    return all.map((s) => ({ id: s.id, space: label(s), kind: s.kind === "project" ? "workspace" : s.kind, name: s.project, memories: n.get(s.id) ?? 0 }));
  });
}

/** Secret removal for a title/content pair; reports what was removed so callers can tell the user. */
export function clean(title: string, content: string) {
  const t = redact(stripPrivate(title));
  const c = redact(stripPrivate(content));
  const found = { ...t.found };
  for (const [k, n] of Object.entries(c.found)) found[k] = (found[k] ?? 0) + n;
  return { title: t.text, content: c.text, redacted: Object.keys(found).length ? found : undefined };
}

/** The writable space a new memory (or document) goes to, and the personal `context` it applies in. */
export async function targetSpace(
  c: PoolClient,
  ctx: Ctx,
  a: z.infer<typeof Where> & { kind?: string; scope?: "personal" | "organization" | "project"; applies_to?: "everywhere" | "this_project" }
) {
  const projectId = await resolveProject(c, ctx, a);
  const scope = a.scope ?? (a.kind === "preference" ? "personal" : projectId ? "project" : "personal");
  const here = projectId ? `project:${projectId}` : a.repo ? `repo:${normalizeRemote(a.repo)}` : null;
  const applies = a.applies_to ?? (a.kind === "preference" || !here ? "everywhere" : "this_project");
  if (applies === "this_project" && !here) throw new NotFoundException("applies_to=this_workspace needs `workspace` (or `repo`)");
  const context = scope === "personal" && applies === "this_project" ? here : null;
  const space = (await spaces(c, ctx, true)).find((s) => s.kind === scope && (scope !== "project" || s.project_id === projectId));
  if (!space && scope === "organization") throw new ForbiddenException("Only organization owners and admins can write organization memory");
  if (!space && !projectId) throw new NotFoundException("No workspace given: pass `workspace` (or `repo`)");
  if (!space) throw notAccessible();
  return { space, context, projectId };
}

type NewMemory = {
  spaceId: string;
  title: string;
  content: string;
  kind: string;
  origin: string;
  status?: "active" | "pending";
  context: string | null;
  vectors: string[];
  agent?: string | null;
  repo?: string | null;
  session?: string | null;
  document?: string | null;
  supersedes?: string | null; // the memory this one replaces, which becomes history
};

/** Writes one memory: the row, its chunks and its graph event. */
export async function insertMemory(c: PoolClient, ctx: Ctx, m: NewMemory): Promise<string> {
  if (m.supersedes) await c.query("UPDATE memories SET status = 'superseded', updated_at = now() WHERE id = $1", [m.supersedes]);
  const { rows } = await c.query(
    `INSERT INTO memories (space_id, title, content, kind, origin, status, source_agent, source_repo, source_session, source_document, supersedes_id, created_by, embedding, context)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [m.spaceId, m.title, m.content, m.kind, m.origin, m.status ?? "active", m.agent ?? null, m.repo ?? null, m.session ?? null, m.document ?? null, m.supersedes ?? null, ctx.userId, m.vectors[0], m.context]
  );
  await writeChunks(c, rows[0].id, m.spaceId, m.vectors);
  await recordMemory(c, rows[0].id); // active ones only; pending ones join on approval
  return rows[0].id;
}

export async function save(ctx: Ctx, input: unknown) {
  const parsed = normalizeWhere(SaveInput.parse(input));
  const { title, content, redacted } = clean(parsed.title, parsed.content);
  const a = { ...parsed, title, content };
  const vectors = await embedMemory(a.title, a.content); // before the transaction: no connection held
  return withUser(ctx, async (c) => {
    const { space, context, projectId } = await targetSpace(c, ctx, a);
    const origin = space.kind === "organization" ? "ADMIN_APPROVED" : a.origin;
    const notice = a.repo && !projectId && !a.scope ? unregisteredRepoNotice(a.repo) : undefined;
    // applies_to only means something for personal memories; project and org memories are scoped by their space.
    const appliesTo = space.kind === "personal" ? { applies_to: context ? "this_workspace" : "everywhere" } : {};
    const where = { space: label(space), ...appliesTo, redacted, notice };

    // Saying the same thing again confirms or updates the memory there is (dedupe.ts).
    const { match, similar } = await findDuplicate(c, { title, content, origin, spaceId: space.id, context, vector: vectors[0] });
    if (match && !a.keep_separate && match.decision === "covered") {
      await confirm(c, match.id);
      await audit(c, ctx, "memory.confirm", match.id, { space: space.id });
      return { id: match.id, action: "already_saved" as const, ...where };
    }
    const replaces = match && !a.keep_separate ? match : null;
    const id = await insertMemory(c, ctx, {
      spaceId: space.id,
      title: a.title,
      content: a.content,
      kind: replaces && a.kind === "note" ? replaces.kind : a.kind,
      origin,
      context,
      vectors,
      agent: a.agent,
      repo: a.repo ? normalizeRemote(a.repo) : null,
      supersedes: replaces?.id,
    });
    await audit(c, ctx, replaces ? "memory.update" : "memory.save", id, { space: space.id, redacted, ...(replaces && { supersedes: replaces.id, automatic: true }) });
    if (replaces) return { id, action: "updated" as const, supersedes: replaces.id, ...where };
    return { id, action: "created" as const, ...where, ...(similar.length && { similar }) };
  });
}

// Hybrid search inside Postgres: vector and lexical candidate lists, fused with Reciprocal Rank
// Fusion (k = 60) instead of adding incomparable raw scores. Lexical terms are OR-ed so a long
// question still matches, and ts_rank_cd ranks rows matching more terms first.
// Relevance floor, because nearest-neighbour search always has a "nearest" row and OR-ed words
// match something: without it gibberish or an off-topic question returned the whole space.
// A memory found only by meaning needs cosine similarity >= MIN_SIMILARITY; one that also shares
// a (non-stopword) word with the query needs only MIN_SIMILARITY - 0.08, since the word match is
// independent evidence (identifiers like recon_exceptions embed weakly). Tuned with bench/eval.mjs
// (bge-small, BGE query prefix): gibberish and off-topic questions reach ~0.57 against some memory;
// true paraphrases go as low as ~0.57 too, which is why the word match matters.
export const MIN_SIMILARITY = Number(process.env.FLASHMEMORY_MIN_SIMILARITY) || 0.58;
// Personal memories tied to a project/repo only count there. $7 = keys of where the agent is
// working, or NULL to skip the check (scope=all).
const IN_CONTEXT = (t: string) => `($7::text[] IS NULL OR ${t}.context IS NULL OR ${t}.context = ANY($7::text[]))`;
const SEARCH_SQL = `
WITH vec AS (
  -- Best chunk per memory: chunk 0 from memories, chunks 1..n from memory_chunks, each list from
  -- its own HNSW index, then the smallest distance per memory.
  SELECT id, d, row_number() OVER (ORDER BY d) AS r FROM (
    SELECT id, min(d) AS d FROM (
      (SELECT id, embedding <=> $1::vector AS d FROM memories
        WHERE status = 'active' AND space_id = ANY($3::uuid[]) AND ${IN_CONTEXT("memories")}
        ORDER BY d LIMIT 40)
      UNION ALL
      (SELECT c.memory_id, c.embedding <=> $1::vector AS d FROM memory_chunks c JOIN memories m ON m.id = c.memory_id
        WHERE m.status = 'active' AND c.space_id = ANY($3::uuid[]) AND ${IN_CONTEXT("m")}
        ORDER BY d LIMIT 120)
    ) u GROUP BY id ORDER BY d LIMIT 40) v
   WHERE d <= $6
), q AS (
  -- Query words OR-ed, minus English stopwords: "how do I ..." otherwise matched most memories on
  -- "how"/"do"/"i" alone. Lexemes stay unstemmed ('simple') to match the tsv column. Only
  -- stopwords -> NULL query -> no lexical hits.
  SELECT to_tsquery('simple', string_agg(quote_literal(lexeme), ' | ')) AS q
    FROM unnest(to_tsvector('simple', $2))
   WHERE to_tsvector('english', lexeme) <> ''::tsvector
), lex AS (
  SELECT id, row_number() OVER (ORDER BY rank DESC) AS r FROM (
    SELECT m.id, ts_rank_cd(m.tsv, q.q) AS rank FROM memories m, q
     WHERE m.status = 'active' AND m.space_id = ANY($3::uuid[]) AND m.tsv @@ q.q AND ${IN_CONTEXT("m")}
       AND LEAST(m.embedding <=> $1::vector,
                 (SELECT min(c.embedding <=> $1::vector) FROM memory_chunks c WHERE c.memory_id = m.id)) <= $6
     ORDER BY rank DESC LIMIT 40) l
)
SELECT m.id, m.space_id, m.title, m.content, m.kind, m.origin, m.created_at, m.confirmed_at,
       COALESCE(1.0 / (60 + vec.r), 0) + COALESCE(1.0 / (60 + lex.r), 0) AS score,
       vec.d AS distance, lex.id IS NOT NULL AS by_words,
       -- chunks closest to the query (0 = memories.embedding), best first: what the reranker reads
       (SELECT array_agg(b.idx ORDER BY b.d) FROM (
          SELECT 0 AS idx, m.embedding <=> $1::vector AS d
          UNION ALL SELECT c.idx, c.embedding <=> $1::vector FROM memory_chunks c WHERE c.memory_id = m.id
          ORDER BY d LIMIT 2) b) AS best_chunks
  FROM memories m
  LEFT JOIN vec ON vec.id = m.id
  LEFT JOIN lex ON lex.id = m.id
 WHERE (vec.d <= $5 OR lex.id IS NOT NULL)
 ORDER BY score DESC, m.created_at DESC
 LIMIT $4`;

// Reranking (FLASHMEMORY_RERANK): the hybrid search above gathers RERANK_TOP candidates without the
// similarity floor (measured on LongMemEval: the floor hid evidence from ~9% of questions), the
// reranker reads the question with each candidate's best-matching passages, and its score, 0..1, is
// the result's relevance: results are ordered by it and those below RERANK_MIN are dropped.
const RERANK_TOP = () => Number(process.env.FLASHMEMORY_RERANK_TOP) || 30;
const RERANK_CHUNKS = () => Math.min(2, Math.max(1, Number(process.env.FLASHMEMORY_RERANK_CHUNKS) || 1));
const RERANK_MIN = () => Number(process.env.FLASHMEMORY_RERANK_MIN ?? 0.02);

// Relative floor (FLASHMEMORY_SIMILARITY_SPREAD, experimental): the query must still clear the absolute
// floor with at least one result (so gibberish returns nothing), and then results within `spread` of
// the best one count too, even below the floor. Long memories (chat logs, documents) match on one
// passage and score lower overall; this keeps them once the query clearly matches something.
const SIMILARITY_SPREAD = () => (process.env.FLASHMEMORY_SIMILARITY_SPREAD ? Number(process.env.FLASHMEMORY_SIMILARITY_SPREAD) : null);
function relativeFloor<T extends { relevance: number | null; by_words: boolean }>(rows: T[], spread: number) {
  const passes = (r: T) => r.relevance !== null && (r.relevance >= MIN_SIMILARITY || (r.by_words && r.relevance >= MIN_SIMILARITY - 0.08));
  if (!rows.some(passes)) return [];
  const best = Math.max(...rows.map((r) => r.relevance ?? 0));
  return rows.filter((r) => passes(r) || (r.relevance !== null && r.relevance >= best - spread));
}

type Hit = { id: string; space_id: string; title: string; content: string; kind: string; origin: string; created_at: Date; confirmed_at: Date | null; score: string; distance: number | null; by_words: boolean; best_chunks: number[] | null };

export async function search(ctx: Ctx, input: unknown, queryVector?: string) {
  const a = normalizeWhere(SearchInput.parse(input));
  const vector = queryVector ?? (await embed(a.query, "query"));
  const reranking = rerankEnabled();
  const found = await withUser(ctx, async (c) => {
    const projectId = await resolveProject(c, ctx, a);
    const allowed = pick(await spaces(c, ctx), a.scope, projectId);
    const byId = new Map(allowed.map((s) => [s.id, s]));
    const keys = a.scope === "all" ? null : await locationKeys(c, a, projectId);
    // Reranking or a relative floor: no floor in SQL (2 = any cosine distance); decided below.
    const spread = SIMILARITY_SPREAD();
    const floors = reranking || spread !== null ? [2, 2] : [1 - MIN_SIMILARITY, 1 - (MIN_SIMILARITY - 0.08)];
    const { rows } = await c.query(SEARCH_SQL, [vector, a.query, [...byId.keys()], reranking ? Math.max(a.limit, RERANK_TOP()) : a.limit, ...floors, keys]);
    await audit(c, ctx, "memory.search", null, { scope: a.scope, spaces: [...byId.keys()], results: rows.slice(0, a.limit).map((r) => r.id) });
    return { rows: rows as Hit[], byId };
  });
  let rows = found.rows.map((r) => ({ ...r, relevance: r.distance === null ? null : Math.max(0, 1 - r.distance) }));
  if (!reranking && SIMILARITY_SPREAD() !== null) rows = relativeFloor(rows, SIMILARITY_SPREAD()!);
  if (reranking && rows.length) {
    const n = RERANK_CHUNKS();
    const pairs = rows.flatMap((r, i) => {
      const parts = chunk(r.content);
      return (r.best_chunks ?? [0]).slice(0, n).map((idx) => ({ i, text: `${r.title}\n${parts[idx] ?? parts[0]}` }));
    });
    const scores = await rerank(a.query, pairs.map((p) => p.text));
    const best = new Array(rows.length).fill(0);
    pairs.forEach((p, k) => (best[p.i] = Math.max(best[p.i], scores[k])));
    rows = rows
      .map((r, i) => ({ ...r, relevance: best[i] }))
      .filter((r) => r.relevance >= RERANK_MIN())
      .sort((x, y) => y.relevance - x.relevance || Number(y.score) - Number(x.score));
  }
  return rows.slice(0, a.limit).map(({ space_id, score, distance, by_words, best_chunks, relevance, ...r }) => ({
    ...r,
    space: label(found.byId.get(space_id)!),
    score: Number(score),
    relevance: relevance === null ? null : Math.round(relevance * 1000) / 1000,
    matched: distance !== null && by_words ? "meaning+keywords" : by_words ? "keywords" : "meaning",
  }));
}

/** Newest active memories in one readable space, or in all of them when `space` is left out, for
 * browsing. Page with `before` (a created_at). */
export async function list(ctx: Ctx, input: unknown) {
  const a = z
    .object({ space: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(30), before: z.iso.datetime({ offset: true }).optional() })
    .parse(input);
  return withUser(ctx, async (c) => {
    const all = await spaces(c, ctx);
    const chosen = a.space ? all.filter((s) => s.id === a.space) : all;
    if (a.space && !chosen.length) throw new NotFoundException("Space not found or not accessible");
    const byId = new Map(chosen.map((s) => [s.id, s]));
    const { rows } = await c.query(
      `SELECT id, space_id, title, content, kind, origin, created_at, confirmed_at FROM memories
        WHERE space_id = ANY($1::uuid[]) AND status = 'active' AND ($2::timestamptz IS NULL OR created_at < $2)
        ORDER BY created_at DESC LIMIT $3`,
      [[...byId.keys()], a.before ?? null, a.limit]
    );
    return rows.map(({ space_id, ...r }) => ({ ...r, space: label(byId.get(space_id)!) }));
  });
}

const GET_SQL = `
SELECT m.id, m.space_id, m.title, m.content, m.kind, m.origin, m.status, m.supersedes_id,
       (SELECT n.id FROM memories n WHERE n.supersedes_id = m.id) AS superseded_by,
       m.source_agent, m.source_repo, u.email AS created_by, m.created_at, m.confirmed_at, m.merged_into,
       (SELECT json_build_object('id', d.id, 'filename', d.filename) FROM document_imports d WHERE d.id = m.source_document) AS source_document
  FROM memories m LEFT JOIN users u ON u.id = m.created_by
 WHERE m.id = $1 AND m.space_id IN (SELECT xg_spaces($2, $3, $4))`;

export async function get(ctx: Ctx, memoryId: string) {
  if (!id.safeParse(memoryId).success) throw new NotFoundException("Memory not found");
  return withUser(ctx, async (c) => {
    const { rows } = await c.query(GET_SQL, [memoryId, ctx.userId, ctx.orgId, false]);
    if (!rows[0]) throw new NotFoundException("Memory not found");
    const space = (await spaces(c, ctx)).find((s) => s.id === rows[0].space_id)!;
    const { space_id, ...m } = rows[0];
    return { ...m, space: label(space) };
  });
}

/** A change never overwrites: it adds a new version that supersedes the old one, which stays readable. */
export async function update(ctx: Ctx, memoryId: string, input: unknown) {
  const a = UpdateInput.parse(input);
  if (!id.safeParse(memoryId).success) throw new NotFoundException("Memory not found");
  return withUser(ctx, async (c) => {
    const { rows } = await c.query(`${GET_SQL} FOR UPDATE OF m`, [memoryId, ctx.userId, ctx.orgId, true]);
    const old = rows[0];
    if (!old) throw new NotFoundException("Memory not found");
    if (old.status === "pending") throw new ConflictException("Memory is waiting for review: approve it (with edits) instead");
    if (old.status !== "active") throw new ConflictException(`Memory was already superseded by ${old.superseded_by}`);
    const { title, content, redacted } = clean(a.title ?? old.title, a.content ?? old.content);
    // ponytail: embeds while holding the row lock (~tens of ms); fine at this write rate.
    const vectors = await embedMemory(title, content);
    await c.query("UPDATE memories SET status = 'superseded', updated_at = now() WHERE id = $1", [memoryId]);
    const ins = await c.query(
      `INSERT INTO memories (space_id, title, content, kind, origin, supersedes_id, source_agent, source_repo, created_by, embedding, context)
       SELECT space_id, $2, $3, $4, origin, id, source_agent, source_repo, $5, $6, context FROM memories WHERE id = $1
       RETURNING id, space_id`,
      [memoryId, title, content, a.kind ?? old.kind, ctx.userId, vectors[0]]
    );
    await writeChunks(c, ins.rows[0].id, ins.rows[0].space_id, vectors);
    await recordMemory(c, ins.rows[0].id);
    await audit(c, ctx, "memory.update", ins.rows[0].id, { supersedes: memoryId, redacted });
    return { id: ins.rows[0].id as string, supersedes: memoryId, redacted };
  });
}

// ---------- review inbox (automatically extracted memories) ----------

/** Pending memories in spaces the caller can write, newest first. */
export async function inbox(ctx: Ctx) {
  return withUser(ctx, async (c) => {
    const writable = await spaces(c, ctx, true);
    const byId = new Map(writable.map((s) => [s.id, s]));
    const { rows } = await c.query(
      `SELECT id, space_id, title, content, kind, origin, source_agent, source_repo, created_at FROM memories
        WHERE status = 'pending' AND space_id = ANY($1::uuid[]) ORDER BY created_at DESC LIMIT 200`,
      [[...byId.keys()]]
    );
    return rows.map(({ space_id, ...r }) => ({ ...r, space: label(byId.get(space_id)!) }));
  });
}

/** Approves a pending memory, optionally with edits; it becomes searchable. Reject = forget. */
export async function approve(ctx: Ctx, memoryId: string, input: unknown) {
  const a = z.object({ title: z.string().trim().min(1).max(200).optional(), content: z.string().trim().min(1).max(20000).optional(), kind: z.enum(KINDS).optional() }).parse(input ?? {});
  if (!id.safeParse(memoryId).success) throw new NotFoundException("Memory not found");
  return withUser(ctx, async (c) => {
    const { rows } = await c.query(`${GET_SQL} FOR UPDATE OF m`, [memoryId, ctx.userId, ctx.orgId, true]);
    const m = rows[0];
    if (!m || m.status !== "pending") throw new NotFoundException("No pending memory with that id");
    const { title, content } = clean(a.title ?? m.title, a.content ?? m.content);
    const changed = title !== m.title || content !== m.content;
    const vectors = changed ? await embedMemory(title, content) : null;
    // Approving a rewording or a new value of something already saved replaces it.
    const row = (await c.query("SELECT embedding::text AS v, context FROM memories WHERE id = $1", [memoryId])).rows[0];
    const { match } = await findDuplicate(c, { title, content, origin: "USER_ASSERTED", spaceId: m.space_id, context: row.context, vector: vectors?.[0] ?? row.v, except: memoryId });
    if (match) await c.query("UPDATE memories SET status = 'superseded', updated_at = now() WHERE id = $1", [match.id]);
    await c.query(
      `UPDATE memories SET status = 'active', title = $2, content = $3, kind = $4, embedding = COALESCE($5::vector, embedding), supersedes_id = $6, updated_at = now()
        WHERE id = $1`,
      [memoryId, title, content, a.kind ?? m.kind, vectors?.[0] ?? null, match?.id ?? null]
    );
    if (vectors) {
      await c.query("DELETE FROM memory_chunks WHERE memory_id = $1", [memoryId]);
      await writeChunks(c, memoryId, m.space_id, vectors);
    }
    await recordMemory(c, memoryId);
    await audit(c, ctx, "memory.approve", memoryId, { edited: changed, supersedes: match?.id });
    return { id: memoryId, status: "active", ...(match && { supersedes: match.id }) };
  });
}

/** Deletes the memory and every version in its chain, so forgotten content is really gone. */
export async function forget(ctx: Ctx, memoryId: string) {
  if (!id.safeParse(memoryId).success) throw new NotFoundException("Memory not found");
  return withUser(ctx, async (c) => {
    const { rows } = await c.query(
      `WITH RECURSIVE start AS (
         SELECT id, supersedes_id FROM memories WHERE id = $1 AND space_id IN (SELECT xg_spaces($2, $3, true))
       ), older AS (
         SELECT id, supersedes_id FROM start
         UNION SELECT m.id, m.supersedes_id FROM memories m JOIN older o ON m.id = o.supersedes_id
       ), newer AS (
         SELECT id FROM start
         UNION SELECT m.id FROM memories m JOIN newer n ON m.supersedes_id = n.id
       ), chain AS (SELECT id FROM older UNION SELECT id FROM newer
       ), copies AS ( -- duplicates merged into it, with their own older versions
         SELECT id, supersedes_id FROM memories WHERE merged_into IN (SELECT id FROM chain)
         UNION SELECT m.id, m.supersedes_id FROM memories m JOIN copies o ON m.id = o.supersedes_id
       )
       DELETE FROM memories WHERE id IN (SELECT id FROM chain UNION SELECT id FROM copies) RETURNING id, space_id`,
      [memoryId, ctx.userId, ctx.orgId]
    );
    if (!rows.length) throw new NotFoundException("Memory not found");
    // The graph keeps nothing a forgotten memory said (unless another source says it too).
    await recordForget(c, rows.map((r) => ({ spaceId: r.space_id, sourceId: r.id })));
    await audit(c, ctx, "memory.forget", memoryId, { deleted: rows.map((r) => r.id) });
    return { deleted: rows.length };
  });
}
