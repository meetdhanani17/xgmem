import Link from "next/link";
import { api } from "@/lib/api";
import { day, humanize, statusLabel, type Trust, trustReasons, typeLabel } from "@/lib/knowledge";
import { spaceName } from "@/lib/spaces";

type Support = { sourceId: string; memoryId: string | null; title: string; quote: string | null };
type Claim = {
  claimId: string;
  value: string;
  status: string;
  trust: Trust;
  validFrom: string | null;
  validUntil: string | null;
  observedAt: string | null;
  support: Support[];
};
type Fact = { predicate: string; scope: string | null; current: string[]; disputed: boolean; timeline: Claim[] };
type Entity = {
  id: string;
  name: string;
  type: string;
  aliases: string[];
  space: string;
  facts: Fact[];
  relations: { direction: "in" | "out"; predicate: string; id: string; name: string; type: string }[];
  mentionedIn: { sourceId: string; memoryId: string | null; title: string }[];
};

function Status({ status }: { status: string }) {
  const s = statusLabel[status] ?? { text: status.toLowerCase(), tone: "" };
  return <span className={`tag ${s.tone}`}>{s.text}</span>;
}

/** Where a value came from: the memory (linked) and the exact words it was taken from. */
function Sources({ support }: { support: Support[] }) {
  if (!support.length) return null;
  return (
    <ul className="sources">
      {support.map((s) => (
        <li key={s.sourceId}>
          {s.memoryId ? <Link href={`/memories/${s.memoryId}`}>{s.title}</Link> : <span>{s.title}</span>}
          {s.quote && <q>{s.quote}</q>}
        </li>
      ))}
    </ul>
  );
}

function when(c: Claim) {
  const from = day(c.validFrom);
  const until = day(c.validUntil);
  if (from && until) return `${from} – ${until}`;
  if (from) return `since ${from}`;
  if (until) return `until ${until}`;
  return `recorded ${day(c.observedAt) ?? "–"}`;
}

export default async function EntityPage({ params }: { params: Promise<{ space: string; entity: string }> }) {
  const { space, entity } = await params;
  const e = await api<Entity>(`/v1/knowledge/entities/${encodeURIComponent(entity)}?space=${encodeURIComponent(space)}`);
  const changed = e.facts.filter((f) => f.timeline.filter((c) => c.status !== "PLANNED").length > 1).length;
  const conflicts = e.facts.filter((f) => f.disputed).length;
  return (
    <>
      <p>
        <Link href={`/knowledge?space=${space}`}>← Knowledge in {spaceName(e.space)}</Link>
      </p>
      <h1>{e.name}</h1>
      <div className="row small" style={{ gap: 6, marginBottom: 20 }}>
        <span className="tag blue">{typeLabel(e.type)}</span>
        {e.aliases.length > 0 && <span className="muted">also called {e.aliases.join(", ")}</span>}
      </div>

      <div className="card">
        <div className="between">
          <h2>What is known</h2>
          <span className="small muted">
            {e.facts.length} fact{e.facts.length === 1 ? "" : "s"}
            {changed > 0 && ` · ${changed} changed over time`}
            {conflicts > 0 && ` · ${conflicts} with conflicting sources`}
          </span>
        </div>
        {e.facts.length === 0 && (
          <p className="muted">
            No facts yet. {e.mentionedIn.length > 0 ? "It is mentioned in the memories below." : ""} Facts appear when the server extracts them with an LLM.
          </p>
        )}
        {e.facts.map((f) => {
          const now = f.timeline.filter((c) => f.current.includes(c.claimId));
          return (
            <div key={`${f.predicate}:${f.scope ?? ""}`} className="fact">
              <div className="between">
                <strong>
                  {humanize(f.predicate)}
                  {f.scope && <span className="muted"> · {f.scope}</span>}
                </strong>
                {f.disputed && <span className="tag bad">sources disagree</span>}
              </div>
              <div className="fact-now">
                {now.length === 0 ? (
                  <span className="muted">No current value</span>
                ) : (
                  now.map((c) => (
                    <span key={c.claimId} className="value">
                      {c.value}
                    </span>
                  ))
                )}
              </div>
              <ol className="timeline">
                {f.timeline.map((c) => (
                  <li key={c.claimId} className={f.current.includes(c.claimId) ? "now" : c.status === "PLANNED" ? "planned" : "past"}>
                    <div className="between">
                      <span>
                        <span className="value">{c.value}</span> <Status status={c.status} />
                      </span>
                      <span className="small muted">{when(c)}</span>
                    </div>
                    {f.current.includes(c.claimId) && (
                      <p className="small muted">
                        {c.trust.level} trust: {trustReasons(c.trust)}
                      </p>
                    )}
                    <Sources support={c.support} />
                  </li>
                ))}
              </ol>
            </div>
          );
        })}
      </div>

      {e.relations.length > 0 && (
        <div className="card">
          <h2>Connected to</h2>
          <table>
            <tbody>
              {e.relations.map((r) => (
                <tr key={`${r.direction}:${r.predicate}:${r.id}`}>
                  <td className="small muted">{r.direction === "out" ? `${e.name} ${humanize(r.predicate)}` : `${humanize(r.predicate)} ${e.name}`}</td>
                  <td>
                    {r.direction === "in" && <span className="small muted">from </span>}
                    <Link href={`/knowledge/${space}/${r.id}`}>{r.name}</Link> <span className="tag">{typeLabel(r.type)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {e.mentionedIn.length > 0 && (
        <div className="card">
          <h2>Mentioned in</h2>
          <ul className="sources">
            {e.mentionedIn.map((m) => (
              <li key={m.sourceId}>{m.memoryId ? <Link href={`/memories/${m.memoryId}`}>{m.title}</Link> : m.title}</li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
