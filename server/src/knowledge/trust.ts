import "../env"; // old XGMEM_* setting names still work
import { engine } from "./engine";

// How far to rely on a fact. The extractor's confidence says how clearly a text states something, not
// whether it is true: "Billing is probably owned by Ravi" can be read with confidence 1.00. Trust looks
// at the evidence instead: who stands behind it, whether the exact words were found in the source, how
// many independent sources say so, and whether others disagree. Age is reported next to it.

export type Evidence = { origin: string | null; kind: string | null; quote: string | null; current: boolean; observedAt: string | null; text: string | null };
export type Trust = {
  level: "high" | "medium" | "low";
  score: number; // 0..1, used for ranking
  /** Sources that say it on their own: copies and older versions of one text count once. */
  independent: number;
  basis: "person" | "verified" | "document" | "assistant";
  quoted: boolean;
  lastConfirmed: string | null;
  stale: boolean; // not confirmed for STALE_DAYS
};

export const STALE_DAYS = () => Number(process.env.FLASHMEMORY_STALE_DAYS) || 180;
export const ageDays = (at: string | Date, now = Date.now()) => Math.max(0, (now - new Date(at).getTime()) / 86_400_000);

const BASE = { verified: 0.9, person: 0.85, document: 0.7, assistant: 0.5 } as const;
const basisOf = (e: Evidence): Trust["basis"] =>
  e.kind === "document" ? "document" : e.origin === "USER_ASSERTED" ? "person" : e.origin === "REPOSITORY_VERIFIED" || e.origin === "ADMIN_APPROVED" ? "verified" : "assistant";

/** Number of texts that are not reworded copies of one another. */
export function independentTexts(texts: string[]) {
  const kept: Set<string>[] = [];
  for (const t of texts) {
    const w = new Set(engine.terms(t));
    // Share of the shorter text's words found in the other: a copy with a sentence added is still a copy.
    const copy = kept.some((k) => {
      const [small, big] = k.size < w.size ? [k, w] : [w, k];
      return small.size > 0 && [...small].filter((x) => big.has(x)).length / small.size >= 0.75;
    });
    if (!copy) kept.push(w);
  }
  return Math.max(1, kept.length);
}

export function trustOf(all: Evidence[], confidence: number, status: string, now = Date.now()): Trust {
  const current = all.filter((e) => e.current);
  const used = current.length ? current : all;
  const independent = independentTexts(used.map((e) => e.text ?? "").filter(Boolean));
  const best = used.reduce<Evidence | null>((b, e) => (!b || BASE[basisOf(e)] > BASE[basisOf(b)] ? e : b), null);
  const basis = best ? basisOf(best) : "assistant";
  const quoted = used.some((e) => !!e.quote);
  let score = 1 - (1 - BASE[basis] * (quoted ? 1 : 0.85)) * 0.7 ** (independent - 1);
  if (basis === "assistant") score = Math.min(score, 0.69); // assistants agreeing with each other is not proof
  score *= 0.6 + 0.4 * Math.min(1, Math.max(0, confidence));
  if (status === "DISPUTED") score *= 0.6;
  if (status === "UNVERIFIED") score *= 0.7;
  const lastConfirmed = used.map((e) => e.observedAt).filter((d): d is string => !!d).sort().at(-1) ?? null;
  return {
    level: score >= 0.7 ? "high" : score >= 0.45 ? "medium" : "low",
    score: Math.round(score * 1000) / 1000,
    independent,
    basis,
    quoted,
    lastConfirmed,
    stale: lastConfirmed !== null && ageDays(lastConfirmed, now) > STALE_DAYS(),
  };
}

/** "stated by you, 2 independent sources, last confirmed 2026-10-12" */
export function trustText(t: Trust, personal: boolean) {
  const by = { person: personal ? "stated by you" : "stated by a person", verified: "checked against the source", document: "from a document", assistant: "noted by an assistant" }[t.basis];
  return [
    by,
    t.independent > 1 && `${t.independent} independent sources`,
    !t.quoted && "no exact quote",
    t.lastConfirmed && `last confirmed ${t.lastConfirmed.slice(0, 10)}`,
    t.stale && "possibly outdated",
  ]
    .filter(Boolean)
    .join(", ");
}
