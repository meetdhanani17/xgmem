import { BadRequestException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { z } from "zod";
import { audit, type Ctx, withUser } from "./db";
import { graphEnabled } from "./knowledge/graph";
import { recordForget, recordMemory } from "./knowledge/ledger";
import { label, spaces } from "./memories";

// Duplicates. A memory saved again in other words must not become a second record: copies crowd search
// results and make a fact look better supported than it is. Closeness in meaning alone cannot decide
// this: with bge-small, true rewordings score 0.93-0.96, but so do "60 requests per minute" and "120
// requests per minute", "enabled" and "not enabled", or a "light theme" and a "dark theme" rule. So a pair
// must be close (NEAR) and then the words decide: names, numbers and identifiers, negation, and one word
// swapped for another in the same place. When unsure, both are kept and shown for review: a copy too many
// is a nuisance, a merged difference is a wrong answer.

export const NEAR = 0.9; // cosine similarity: candidates for the automatic decision
const NEAR_SAME_TITLE = 0.8; // under the very same title a new value moves the meaning further
const REVIEW = 0.84; // cosine similarity: pairs worth showing a person

export type Text = { title: string; content: string; origin: string };
/** covered: the new text adds nothing. update: it restates or changes the old one. different: keep both. */
export type Verdict = { decision: "covered" | "update" | "different"; changed: boolean };

const STOP = new Set(
  "a an and are as at be been being but by can could did do does for from had has have how in into is it its of on or our should so than that the their them then there these they this those to up us was we were what when where which who will with would you your i my me also just now currently".split(" ")
);
const NEGATIONS = new Set(["not", "no", "never", "without", "cannot", "cant", "dont", "doesnt", "isnt", "arent", "wont", "disabled", "off"]);

/** Light stemming, enough for "stacks"/"stack" and "defined"/"defines". Never applied to identifiers. */
const stem = (w: string) => {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  for (const e of ["ing", "ed", "es", "s", "e"]) if (w.length > e.length + 2 && w.endsWith(e)) return w.slice(0, -e.length);
  return w;
};

type Words = { all: Set<string>; hard: Set<string>; negated: boolean };
/** The words that carry meaning; `hard` ones are values and names (numbers, identifiers, capitalized words). */
function words(title: string, content: string): Words {
  const all = new Set<string>();
  const hard = new Set<string>();
  let negated = false;
  const text = `${title}.\n${content}`;
  for (const m of text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}._/#%@:+-]*/gu)) {
    const raw = m[0].replace(/[._/#@:+-]+$/, "");
    const low = raw.toLowerCase();
    if (NEGATIONS.has(low.replace(/['’]/g, "")) || /^n?[’']t\b/.test(text.slice(m.index + raw.length))) negated = true;
    const acronym = /^\p{Lu}{2,}$/u.test(raw); // "US" is a place, "us" is not
    if ((STOP.has(low) && !acronym) || NEGATIONS.has(low) || low.length < 2 && !/\d/.test(low)) continue;
    const start = /(^|[.!?\n:]\s*|["(]\s*)$/.test(text.slice(Math.max(0, m.index - 3), m.index)); // capital of a sentence, not a name
    const value = /\d/.test(raw) || /[._/#@:+-]/.test(raw) || /\p{Lu}/u.test(raw.slice(1));
    const name = /^\p{Lu}/u.test(raw) && !start;
    const w = value ? low : stem(low);
    all.add(w);
    if (value || name) hard.add(w);
  }
  return { all, hard, negated };
}
/** Words in order, for spotting swaps; articles do not count as neighbours. */
const sequence = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._/#%@:+-]*/gu) ?? []).map((w) => w.replace(/[._/#@:+-]+$/, "")).filter((w) => !/^(a|an|the)$/.test(w)).map((w) => (/\d/.test(w) ? w : stem(w)));

/** One or two words replaced by others between the same neighbours: "in the [light|dark] theme". A
 * reworded sentence moves its words around, so both words must be missing from the other text; a swap in
 * place means a different thing or a new value. */
function swapped(x: string, y: string, allX: Set<string>, allY: Set<string>) {
  const [a, b] = [sequence(x).slice(0, 400), sequence(y).slice(0, 400)];
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  let [i, j] = [0, 0];
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const [i0, j0] = [i, j];
    while (i < a.length && j < b.length && a[i] !== b[j]) if (lcs[i + 1][j] >= lcs[i][j + 1]) i++; else j++;
    if (i >= a.length || j >= b.length) [i, j] = [a.length, b.length];
    const [n, m] = [i - i0, j - j0];
    if (n <= 2 && m <= 2 && a.slice(i0, i).some((w) => isNew(w, allY)) && b.slice(j0, j).some((w) => isNew(w, allX))) return true;
  }
  return false;
}
const isNew = (w: string, other: Set<string>) => !STOP.has(w) && !NEGATIONS.has(w) && !other.has(w);
const missing = (from: Set<string>, inOther: Set<string>) => [...from].filter((w) => !inOther.has(w));
const share = (from: Set<string>, inOther: Set<string>) => (from.size ? 1 - missing(from, inOther).length / from.size : 1);
const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** What a person or a source stands behind outranks what an agent concluded. */
const strength = (origin: string) => (origin === "AGENT_INFERRED" ? 0 : 1);

/** Compares two memories by their words. `sim` is their closeness in meaning. */
export function compare(old: Text, next: Text, sim = 1): Verdict {
  if (plain(old.content) === plain(next.content)) return { decision: "covered", changed: false };
  const a = words(old.title, old.content);
  const b = words(next.title, next.content);
  const sameTitle = plain(old.title) === plain(next.title);
  // Values and names decide. Titles repeat them, so a name moved between title and text is not a change.
  const lost = missing(a.hard, b.all);
  const added = missing(b.hard, a.all);
  const [oldAll, nextAll] = [old, next].map((t) => new Set(sequence(`${t.title} ${t.content}`)));
  const swap = swapped(old.content, next.content, oldAll, nextAll) || (!sameTitle && swapped(old.title, next.title, oldAll, nextAll));
  const changed = a.negated !== b.negated || lost.length > 0 || added.length > 0 || swap;
  const weaker = strength(next.origin) < strength(old.origin);
  if (sim < NEAR && !(sameTitle && share(a.all, b.all) >= 0.6)) return { decision: "different", changed };
  if (a.negated === b.negated && !swap && !missing(b.all, a.all).length) return { decision: "covered", changed: false };
  // Under the same title, a different value is a change to the same thing ("API rate limit": 60, now 120).
  // An agent's conclusion never overwrites what a person said, though.
  if (sameTitle && share(a.all, b.all) >= 0.5) return weaker ? { decision: changed ? "different" : "covered", changed } : { decision: "update", changed };
  // Otherwise it must say the same thing: no name, value or negation lost, and most of the wording kept.
  if (a.negated === b.negated && !swap && !lost.length && share(a.all, b.all) >= 0.75) {
    if (!weaker) return { decision: "update", changed };
    return added.length ? { decision: "different", changed } : { decision: "covered", changed };
  }
  return { decision: "different", changed };
}

export type Similar = { id: string; title: string; similarity: number };
type Near = Text & { id: string; kind: string; status: string; sim: number };

/** Serializes saves into one space, so two agents saving the same thing at once cannot both insert it. */
const lock = (c: PoolClient, spaceId: string) => c.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 11))", [spaceId]);

/** Finds what a new memory duplicates in its space (and personal context). `similar`: close, but kept apart. */
export async function findDuplicate(
  c: PoolClient,
  m: Text & { spaceId: string; context: string | null; vector: string; except?: string },
  statuses: ("active" | "pending")[] = ["active"]
): Promise<{ match: (Near & Verdict) | null; similar: Similar[] }> {
  await lock(c, m.spaceId);
  const { rows } = await c.query(
    `SELECT id, title, content, kind, origin, status, 1 - (embedding <=> $1::vector) AS sim FROM memories
      WHERE space_id = $2 AND status = ANY($3::text[]) AND context IS NOT DISTINCT FROM $4 AND id IS DISTINCT FROM $5
      ORDER BY embedding <=> $1::vector LIMIT 5`,
    [m.vector, m.spaceId, statuses, m.context, m.except ?? null]
  );
  const similar: Similar[] = [];
  for (const r of rows as Near[]) {
    if (Number(r.sim) < NEAR_SAME_TITLE) break;
    const v = compare(r, m, Number(r.sim));
    if (v.decision !== "different") return { match: { ...r, ...v }, similar };
    if (Number(r.sim) >= NEAR) similar.push({ id: r.id, title: r.title, similarity: Math.round(Number(r.sim) * 100) / 100 });
  }
  return { match: null, similar };
}

/** The same thing was said again: it still holds. */
export const confirm = (c: PoolClient, id: string) => c.query("UPDATE memories SET confirmed_at = now() WHERE id = $1", [id]);

// ---------- duplicates already stored: a person decides ----------

const MAX_SCANNED = 2000; // newest memories looked at per request

/** Groups of likely duplicates in spaces the caller can write. Nothing is changed. */
export async function duplicates(ctx: Ctx) {
  return withUser(ctx, async (c) => {
    const writable = await spaces(c, ctx, true);
    const byId = new Map(writable.map((s) => [s.id, s]));
    const { rows: pairs } = await c.query(
      `WITH mine AS MATERIALIZED (
         SELECT id, space_id, context, embedding FROM memories
          WHERE status = 'active' AND space_id = ANY($1::uuid[]) ORDER BY created_at DESC LIMIT $2)
       SELECT m.id AS a, n.id AS b, n.sim FROM mine m CROSS JOIN LATERAL (
         SELECT o.id, 1 - (o.embedding <=> m.embedding) AS sim FROM memories o
          WHERE o.space_id = m.space_id AND o.status = 'active' AND o.context IS NOT DISTINCT FROM m.context AND o.id <> m.id
          ORDER BY o.embedding <=> m.embedding LIMIT 5) n
        WHERE n.sim >= $3
          AND NOT EXISTS (SELECT 1 FROM memory_distinct d WHERE d.a = least(m.id, n.id) AND d.b = greatest(m.id, n.id))`,
      [[...byId.keys()], MAX_SCANNED, REVIEW]
    );
    if (!pairs.length) return { groups: [] };
    const { rows } = await c.query(
      `SELECT id, space_id, title, content, kind, origin, source_agent, created_at, confirmed_at FROM memories WHERE id = ANY($1::uuid[])`,
      [[...new Set(pairs.flatMap((p) => [p.a, p.b]))]]
    );
    const mem = new Map(rows.map((r) => [r.id as string, r]));
    // Very close pairs are always worth a look; the rest only when the wording says they are the same thing.
    const parent = new Map<string, string>();
    const root = (x: string): string => (parent.has(x) && parent.get(x) !== x ? root(parent.get(x)!) : x);
    const best = new Map<string, number>();
    for (const p of pairs.sort((x, y) => Number(y.sim) - Number(x.sim))) {
      const [x, y] = [mem.get(p.a), mem.get(p.b)];
      if (!x || !y) continue;
      const same = compare({ ...x, origin: "" }, { ...y, origin: "" }).decision !== "different" || compare({ ...y, origin: "" }, { ...x, origin: "" }).decision !== "different";
      if (Number(p.sim) < NEAR && !same) continue;
      parent.set(root(p.a), root(p.b));
      if (!parent.has(root(p.b))) parent.set(root(p.b), root(p.b));
      for (const i of [p.a, p.b]) best.set(i, Math.max(best.get(i) ?? 0, Number(p.sim)));
    }
    const groups = new Map<string, string[]>();
    for (const i of best.keys()) groups.set(root(i), [...(groups.get(root(i)) ?? []), i]);
    return {
      groups: [...groups.values()]
        .map((ids) => {
          const ms = ids.map((i) => mem.get(i)!).sort((x, y) => +new Date(y.created_at) - +new Date(x.created_at));
          // Suggested to keep: what a person said, then the most detailed, then the newest.
          const keep = [...ms].sort((x, y) => strength(y.origin) - strength(x.origin) || y.content.length - x.content.length)[0].id as string;
          return {
            space: label(byId.get(ms[0].space_id)!),
            similarity: Math.round(Math.max(...ids.map((i) => best.get(i)!)) * 100) / 100,
            keep,
            memories: ms.map(({ space_id: _s, ...m }) => m),
          };
        })
        .sort((x, y) => y.similarity - x.similarity)
        .slice(0, 100),
    };
  });
}

/** Active memories by id, all in one space the caller can write. */
async function writableGroup(c: PoolClient, ctx: Ctx, ids: string[]) {
  const { rows } = await c.query(
    `SELECT id, space_id FROM memories WHERE id = ANY($1::uuid[]) AND status = 'active' AND space_id IN (SELECT xg_spaces($2, $3, true)) FOR UPDATE`,
    [ids, ctx.userId, ctx.orgId]
  );
  if (rows.length !== ids.length) throw new NotFoundException("Memory not found, or no longer current");
  if (new Set(rows.map((r) => r.space_id)).size > 1) throw new BadRequestException("These memories are in different spaces");
  return rows[0].space_id as string;
}

const MergeInput = z.object({ keep: z.uuid(), remove: z.array(z.uuid()).min(1).max(50) });

/** Keeps one memory of a group. The others leave search and the graph but are not deleted: separate() undoes it. */
export async function merge(ctx: Ctx, input: unknown) {
  const a = MergeInput.parse(input);
  const remove = [...new Set(a.remove)].filter((i) => i !== a.keep);
  if (!remove.length) throw new BadRequestException("Nothing to merge");
  return withUser(ctx, async (c) => {
    const spaceId = await writableGroup(c, ctx, [a.keep, ...remove]);
    await c.query("UPDATE memories SET status = 'superseded', merged_into = $2, updated_at = now() WHERE id = ANY($1::uuid[])", [remove, a.keep]);
    // Saying it twice confirmed it on the later date; merging today says nothing about whether it still holds.
    await c.query(
      `UPDATE memories k SET confirmed_at = greatest(k.confirmed_at, d.at)
         FROM (SELECT max(coalesce(confirmed_at, created_at)) AS at FROM memories WHERE id = ANY($1::uuid[])) d
        WHERE k.id = $2 AND d.at > k.created_at`,
      [remove, a.keep]
    );
    // The copies stop counting as evidence. Their text stays in `memories`.
    await c.query("DELETE FROM kg_sources WHERE id = ANY($1::uuid[])", [remove]);
    await recordForget(c, remove.map((sourceId) => ({ spaceId, sourceId })));
    await audit(c, ctx, "memory.merge", a.keep, { merged: remove });
    return { kept: a.keep, merged: remove.length };
  });
}

async function markDistinct(c: PoolClient, spaceId: string, ids: string[]) {
  const pairs = ids.flatMap((x, i) => ids.slice(i + 1).map((y) => (x < y ? [x, y] : [y, x])));
  await c.query("INSERT INTO memory_distinct (a, b, space_id) SELECT x, y, $3 FROM unnest($1::uuid[], $2::uuid[]) AS t(x, y) ON CONFLICT DO NOTHING", [
    pairs.map((p) => p[0]),
    pairs.map((p) => p[1]),
    spaceId,
  ]);
}

/** These are not duplicates: never suggested again. */
export async function dismiss(ctx: Ctx, input: unknown) {
  const { ids } = z.object({ ids: z.array(z.uuid()).min(2).max(50) }).parse(input);
  return withUser(ctx, async (c) => {
    const spaceId = await writableGroup(c, ctx, [...new Set(ids)]);
    await markDistinct(c, spaceId, [...new Set(ids)]);
    await audit(c, ctx, "memory.keep_separate", ids[0], { ids });
    return { kept: ids.length };
  });
}

/** Undoes a merge, or an automatic update that should have been its own memory: the old one is current
 * again, next to the one that replaced it. */
export async function separate(ctx: Ctx, memoryId: string) {
  if (!z.uuid().safeParse(memoryId).success) throw new NotFoundException("Memory not found");
  return withUser(ctx, async (c) => {
    const { rows } = await c.query(
      `SELECT m.id, m.space_id, m.merged_into, n.id AS successor, n.status AS successor_status
         FROM memories m LEFT JOIN memories n ON n.supersedes_id = m.id
        WHERE m.id = $1 AND m.status = 'superseded' AND m.space_id IN (SELECT xg_spaces($2, $3, true)) FOR UPDATE OF m`,
      [memoryId, ctx.userId, ctx.orgId]
    );
    const m = rows[0];
    if (!m) throw new NotFoundException("No replaced memory with that id");
    const other = (m.merged_into ?? m.successor) as string | null;
    if (m.successor) await c.query("UPDATE memories SET supersedes_id = NULL WHERE id = $1", [m.successor]);
    await c.query("UPDATE memories SET status = 'active', merged_into = NULL, updated_at = now() WHERE id = $1", [memoryId]);
    if (other) await markDistinct(c, m.space_id, [memoryId, other]);
    if (graphEnabled()) {
      // Replayed into the graph as two memories: as one revising the other, the older facts stay "replaced".
      const again = [memoryId, ...(m.successor && m.successor_status === "active" ? [m.successor] : [])];
      const had = await c.query("DELETE FROM kg_sources WHERE id = ANY($1::uuid[]) RETURNING id", [again]);
      await recordForget(c, had.rows.map((r) => ({ spaceId: m.space_id, sourceId: r.id })));
      for (const id of again) await recordMemory(c, id);
    }
    await audit(c, ctx, "memory.separate", memoryId, { from: other });
    return { id: memoryId, status: "active", separated_from: other };
  });
}
