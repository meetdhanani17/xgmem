import Link from "next/link";
import { SpacePicker } from "@/components/SpacePicker";
import { api } from "@/lib/api";
import { pickable, type Space, spaceHint, spaceName } from "@/lib/spaces";

type Memory = { id: string; title: string; content: string; kind: string; origin: string; space: string; created_at: string; notes?: string[] };

/** Search query string for the "In" choice: all, personal, organization or workspace:<name>. */
function scopeQuery(scope: string) {
  if (!scope.startsWith("workspace:")) return `scope=${encodeURIComponent(scope)}`;
  return `scope=workspace&workspace=${encodeURIComponent(scope.slice("workspace:".length))}`;
}

export default async function MemoriesPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; scope?: string; space?: string; workspace?: string }>;
}) {
  const { q, scope = "all", space, workspace } = await searchParams;
  const spaces = await api<Space[]>("/v1/spaces");
  const current = spaces.find((s) => s.id === space) ?? spaces.find((s) => workspace && s.kind === "workspace" && s.name === workspace);
  const memories = q
    ? await api<Memory[]>(`/v1/memories/search?q=${encodeURIComponent(q)}&${scopeQuery(scope)}&limit=30`)
    : await api<Memory[]>(`/v1/memories?${current ? `space=${current.id}&` : ""}limit=50`);
  const options = pickable(spaces, (s) => (s.memories ?? 0) > 0, current?.id);

  return (
    <>
      <h1>Memories</h1>
      <p className="muted">
        What your AI assistants have learned while you work, and what was taken from documents you imported. To add more, connect an assistant or{" "}
        <Link href="/documents">import a document</Link>. Saved something twice? <Link href="/duplicates">Review duplicates</Link>.
      </p>
      <form className="card row" action="/memories">
        <label className="grow">
          Search
          <input name="q" defaultValue={q} placeholder="Who approves discounts for Acme? · Q3 campaign budget · onboarding checklist" />
        </label>
        <label>
          In
          <select name="scope" defaultValue={scope}>
            <option value="all">Everything I can access</option>
            {options.map((o) => {
              const s = spaces.find((x) => x.id === o.id)!;
              return (
                <option key={o.id} value={s.space} title={o.hint}>
                  {o.label}
                </option>
              );
            })}
          </select>
        </label>
        <button type="submit">Search</button>
      </form>

      <div className="card">
        <div className="between">
          <h2>{q ? `Results for “${q}”` : current ? `Latest in ${spaceName(current.space)}` : "Latest memories"}</h2>
          {q ? <Link href="/memories">Clear search</Link> : <SpacePicker options={options} value={current?.id ?? ""} allLabel="All my memories" />}
        </div>
        {memories.length === 0 && (
          <p className="muted">
            {q ? "Nothing matches." : "No memories here yet. They appear as your AI assistants save what they learn, or when you "}
            {!q && <Link href="/documents">import a document</Link>}
            {!q && "."}
          </p>
        )}
        {memories.map((m) => (
          <div key={m.id} className="memory">
            <div className="between">
              <Link href={`/memories/${m.id}`}>
                <strong>{m.title}</strong>
              </Link>
              <span className="small muted">{new Date(m.created_at).toLocaleDateString()}</span>
            </div>
            <div className="row small" style={{ gap: 6 }}>
              <span className="tag blue" title={spaceHint(m.space)}>
                {spaceName(m.space)}
              </span>
              <span className="tag">{m.kind}</span>
              <span className="tag">{m.origin.toLowerCase().replace("_", " ")}</span>
            </div>
            {m.notes?.map((n) => (
              <div key={n} className="small muted">
                {n.charAt(0).toUpperCase() + n.slice(1)}
              </div>
            ))}
            <div className="content">{m.content}</div>
          </div>
        ))}
      </div>
    </>
  );
}
