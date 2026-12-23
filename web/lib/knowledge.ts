// Plain-language labels for knowledge graph data (entity types, predicates, claim statuses).

export const statusLabel: Record<string, { text: string; tone: "ok" | "bad" | "" }> = {
  ACTIVE: { text: "current", tone: "ok" },
  DISPUTED: { text: "conflicting", tone: "bad" },
  UNVERIFIED: { text: "unconfirmed", tone: "" },
  SUPERSEDED: { text: "replaced", tone: "" },
  HISTORICAL: { text: "earlier value", tone: "" },
  RETRACTED: { text: "withdrawn", tone: "" },
  PLANNED: { text: "planned", tone: "" },
};

export type Trust = {
  level: "high" | "medium" | "low";
  independent: number;
  basis: "person" | "verified" | "document" | "assistant";
  quoted: boolean;
  lastConfirmed: string | null;
  stale: boolean;
};

/** Why a value deserves the trust it gets, in words. */
export function trustReasons(t: Trust) {
  return [
    { person: "stated by a person", verified: "checked against the source", document: "from a document", assistant: "noted by an assistant" }[t.basis],
    t.independent > 1 && `${t.independent} independent sources`,
    t.lastConfirmed && `last confirmed ${day(t.lastConfirmed)}`,
    t.stale && "possibly outdated",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "reports_to" -> "reports to" */
export const humanize = (s: string) => s.replace(/_/g, " ");

/** "PERSON" -> "Person" */
export const typeLabel = (t: string) => t.charAt(0) + t.slice(1).toLowerCase();

export const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : null);

/** Node colour by kind of thing, in a fixed order (never by rank), validated for colour-blind
 * separation. Red is reserved for conflicts; anything rarer folds into a neutral "Other". */
export const TYPE_GROUPS = [
  { key: "people", label: "People", color: "#257de0", types: ["PERSON"] },
  { key: "orgs", label: "Organizations & teams", color: "#f47230", types: ["ORGANIZATION", "TEAM"] },
  { key: "projects", label: "Projects & deals", color: "#00b894", types: ["PROJECT"] },
  { key: "products", label: "Products & tools", color: "#f2a600", types: ["PRODUCT", "SERVICE", "TOOL", "TECHNOLOGY", "COMPONENT"] },
  { key: "places", label: "Places & events", color: "#ee7fac", types: ["PLACE", "EVENT"] },
  { key: "other", label: "Other", color: "#8a8f99", types: [] as string[] },
] as const;

export const groupOf = (type: string) => TYPE_GROUPS.find((g) => (g.types as readonly string[]).includes(type)) ?? TYPE_GROUPS[TYPE_GROUPS.length - 1];
