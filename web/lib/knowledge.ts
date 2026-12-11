// Plain-language labels for knowledge graph data (entity types, predicates, claim statuses).

export const statusLabel: Record<string, { text: string; tone: "ok" | "bad" | "" }> = {
  ACTIVE: { text: "current", tone: "ok" },
  DISPUTED: { text: "conflicting", tone: "bad" },
  UNVERIFIED: { text: "unconfirmed", tone: "" },
  SUPERSEDED: { text: "replaced", tone: "" },
  HISTORICAL: { text: "earlier value", tone: "" },
  RETRACTED: { text: "withdrawn", tone: "" },
};

/** "reports_to" -> "reports to" */
export const humanize = (s: string) => s.replace(/_/g, " ");

/** "PERSON" -> "Person" */
export const typeLabel = (t: string) => t.charAt(0) + t.slice(1).toLowerCase();

export const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : null);
