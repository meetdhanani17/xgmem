import Link from "next/link";
import { api } from "@/lib/api";
import { typeLabel } from "@/lib/knowledge";
import { type GEdge, type GNode, KnowledgeGraph } from "@/components/KnowledgeGraph";
import { SpacePicker } from "@/components/SpacePicker";
import { pickable, type Space } from "@/lib/spaces";

type Status = {
  enabled: boolean;
  extraction: boolean;
  lastSync: { finished_at: string; backfilled: number; reextracted: number; retried: number; error: string | null } | null;
  spaces: { id: string; has_graph: boolean; pending: number; dead: number; sources: number; last_error: string | null }[];
};
type Entity = { id: string; name: string; type: string; claims: number; current: number; disputed: number; replaced: number; mentions: number };
type List = { entities: Entity[]; types: { type: string; n: number }[]; total: number };

const PAGE = 50;

export default async function KnowledgePage({
  searchParams,
}: {
  searchParams: Promise<{ space?: string; workspace?: string; q?: string; type?: string; page?: string; view?: string }>;
}) {
  const { space, workspace, q, type, page, view = "graph" } = await searchParams;
  const [status, spaces] = await Promise.all([api<Status>("/v1/knowledge/status"), api<Space[]>("/v1/spaces")]);

  if (!status.enabled)
    return (
      <>
        <h1>Knowledge</h1>
        <div className="card">
          <p>The knowledge graph is not switched on for this server.</p>
          <p className="muted small">
            An administrator turns it on by setting <code>FLASHMEMORY_FALKORDB_URL</code>. Memories keep working without it.
          </p>
        </div>
      </>
    );

  const inGraph = (s: Space) => (status.spaces.find((x) => x.id === s.id)?.sources ?? 0) > 0;
  const current =
    spaces.find((s) => s.id === space) ?? spaces.find((s) => workspace && s.kind === "workspace" && s.name === workspace) ?? spaces.find(inGraph) ?? spaces[0];
  const options = pickable(spaces, inGraph, current?.id);
  const state = status.spaces.find((s) => s.id === current?.id);
  const offset = Math.max(0, (Number(page) || 1) - 1) * PAGE;
  const params = new URLSearchParams({ space: current?.id ?? "", limit: String(PAGE), offset: String(offset) });
  if (q) params.set("q", q);
  if (type) params.set("type", type);
  const graphView = view !== "list";
  const list = current && !graphView ? await api<List>(`/v1/knowledge/entities?${params}`) : { entities: [], types: [], total: 0 };
  const picture =
    current && graphView
      ? await api<{ nodes: GNode[]; edges: GEdge[]; total: number; truncated: boolean }>(`/v1/knowledge/graph?space=${current.id}`)
      : { nodes: [], edges: [], total: 0, truncated: false };
  const viewLink = (v: string) => `/knowledge?${new URLSearchParams({ space: current?.id ?? "", ...(v === "list" ? { view: "list" } : {}) })}`;
  const pageLink = (n: number) =>
    `/knowledge?${new URLSearchParams({ space: current!.id, view: "list", ...(q ? { q } : {}), ...(type ? { type } : {}), page: String(n) })}`;
  const pageNo = offset / PAGE + 1;

  return (
    <>
      <h1>Knowledge</h1>
      <p className="muted">
        People, companies, products and everything else your memories mention, with what is known about each: the current value of every fact, what it used to
        be, and where sources disagree.
      </p>

      <div className="between" style={{ marginBottom: 20 }}>
        <div className="seg" role="tablist" aria-label="View">
          <Link href={viewLink("graph")} className={graphView ? "on" : ""} role="tab" aria-selected={graphView}>
            Graph
          </Link>
          <Link href={viewLink("list")} className={graphView ? "" : "on"} role="tab" aria-selected={!graphView}>
            List
          </Link>
        </div>
        <SpacePicker options={options} value={current?.id ?? ""} />
      </div>

      {!status.extraction && (
        <div className="card small">
          <strong>Facts are not being extracted.</strong>{" "}
          <span className="muted">
            Without an LLM configured on the server, the graph only links memories by the names and identifiers they share. An administrator sets{" "}
            <code>OPENROUTER_API_KEY</code> to turn memories into facts with history.
          </span>
        </div>
      )}
      {state && (state.pending > 0 || state.dead > 0) && (
        <div className="card small">
          {state.pending > 0 && <span>{state.pending} recent change(s) are still being added. </span>}
          {state.dead > 0 && (
            <span className="danger-text">
              {state.dead} change(s) could not be added{state.last_error ? `: ${state.last_error}` : ""}.
            </span>
          )}
        </div>
      )}

      {graphView && (
        <div className="card">
          {picture.nodes.length === 0 ? (
            <p className="muted">
              {state?.sources
                ? "No entities found yet in this space's memories."
                : "Nothing here yet. Memories saved in this space are added to the knowledge graph automatically."}
            </p>
          ) : (
            <>
              <KnowledgeGraph key={current!.id} nodes={picture.nodes} edges={picture.edges} space={current!.id} />
              <p className="small muted" style={{ marginTop: 10 }}>
                {picture.truncated
                  ? `Showing the ${picture.nodes.length} entities with the most knowledge, of ${picture.total}. `
                  : `${picture.nodes.length} entities. `}
                Dot size shows how much is known; a dashed red ring means some of its facts conflict. The <Link href={viewLink("list")}>list</Link> shows every
                entity with counts.
              </p>
            </>
          )}
        </div>
      )}

      {!graphView && (
        <form className="card row" action="/knowledge">
          <input type="hidden" name="space" value={current?.id ?? ""} />
          <input type="hidden" name="view" value="list" />
          <label className="grow">
            Find
            <input name="q" defaultValue={q} placeholder="A name: Acme, Priya, onboarding, Q3 campaign…" />
          </label>
          <label>
            Type
            <select name="type" defaultValue={type ?? ""}>
              <option value="">All types</option>
              {list.types.map((t) => (
                <option key={t.type} value={t.type}>
                  {typeLabel(t.type)} ({t.n})
                </option>
              ))}
            </select>
          </label>
          <button type="submit">Show</button>
        </form>
      )}

      {!graphView && (
        <div className="card">
          {list.entities.length === 0 ? (
            <p className="muted">
              {q || type
                ? "Nothing matches."
                : state?.sources
                  ? "No entities found yet in this space's memories."
                  : "Nothing here yet. Memories saved in this space are added to the knowledge graph automatically."}
            </p>
          ) : (
            <>
              <table>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Type</th>
                    <th title="Facts that hold now">Known now</th>
                    <th title="Earlier values that were replaced">Changed</th>
                    <th title="Values that conflict with another source">Conflicts</th>
                    <th title="Passages that mention it">Mentions</th>
                  </tr>
                </thead>
                <tbody>
                  {list.entities.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <Link href={`/knowledge/${current!.id}/${e.id}`}>{e.name}</Link>
                      </td>
                      <td>
                        <span className="tag">{typeLabel(e.type)}</span>
                      </td>
                      <td>{e.current || <span className="muted">–</span>}</td>
                      <td>{e.replaced || <span className="muted">–</span>}</td>
                      <td>{e.disputed ? <span className="tag bad">{e.disputed}</span> : <span className="muted">–</span>}</td>
                      <td>{e.mentions || <span className="muted">–</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="between small" style={{ marginTop: 12 }}>
                <span className="muted">
                  {offset + 1}–{offset + list.entities.length} of {list.total}
                </span>
                <span className="row">
                  {pageNo > 1 && <Link href={pageLink(pageNo - 1)}>← Previous</Link>}
                  {offset + PAGE < list.total && <Link href={pageLink(pageNo + 1)}>Next →</Link>}
                </span>
              </div>
            </>
          )}
        </div>
      )}
      <p className="small muted">
        New memories are added to the graph within seconds; a daily check also adds anything that was missed.
        {status.lastSync &&
          ` Last check: ${new Date(status.lastSync.finished_at).toLocaleString()}${
            status.lastSync.error
              ? " (failed)"
              : status.lastSync.backfilled + status.lastSync.reextracted + status.lastSync.retried
                ? `, ${status.lastSync.backfilled} added, ${status.lastSync.reextracted} re-read, ${status.lastSync.retried} retried.`
                : ", nothing was missing."
          }`}
      </p>
    </>
  );
}
