import Link from "next/link";
import { saveMemory } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, getMe, isAdmin } from "@/lib/api";
import { KINDS, type Space, spaceHint, spaceName } from "@/lib/spaces";

type Memory = { id: string; title: string; content: string; kind: string; origin: string; space: string; created_at: string };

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
  const [me, spaces] = await Promise.all([getMe(), api<Space[]>("/v1/spaces")]);
  const current =
    spaces.find((s) => s.id === space) ?? spaces.find((s) => workspace && s.kind === "workspace" && s.name === workspace) ?? (q ? undefined : spaces[0]);
  const memories = q
    ? await api<Memory[]>(`/v1/memories/search?q=${encodeURIComponent(q)}&${scopeQuery(scope)}&limit=30`)
    : current
      ? await api<Memory[]>(`/v1/memories?space=${current.id}&limit=50`)
      : [];
  const writable = spaces.filter((s) => s.space !== "organization" || isAdmin(me));

  return (
    <>
      <h1>Memories</h1>
      <form className="card row" action="/memories">
        <label className="grow">
          Search
          <input name="q" defaultValue={q} placeholder="Who approves discounts for Acme? · Q3 campaign budget · onboarding checklist" />
        </label>
        <label>
          In
          <select name="scope" defaultValue={scope}>
            <option value="all">Everything I can access</option>
            <option value="personal">Private (only me)</option>
            <option value="organization">Everyone in the organization</option>
            {spaces
              .filter((s) => s.kind === "workspace" || s.space.startsWith("workspace:"))
              .map((s) => (
                <option key={s.id} value={s.space}>
                  {spaceName(s.space)}
                </option>
              ))}
          </select>
        </label>
        <button type="submit">Search</button>
      </form>

      {!q && (
        <div className="spaces">
          {spaces.map((s) => (
            <Link key={s.id} href={`/memories?space=${s.id}`} className={s.id === current?.id ? "on" : ""} title={spaceHint(s.space)}>
              {spaceName(s.space)}
            </Link>
          ))}
        </div>
      )}

      <div className="card">
        <div className="between">
          <h2>{q ? `Results for “${q}”` : current ? `Latest in ${spaceName(current.space)}` : "No spaces"}</h2>
          {q && <Link href="/memories">Clear search</Link>}
        </div>
        {memories.length === 0 && <p className="muted">Nothing here yet.</p>}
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
            <div className="content">{m.content}</div>
          </div>
        ))}
      </div>

      <details className="card">
        <summary>
          <strong>Add a memory</strong>
        </summary>
        <Form action={saveMemory} className="stack" >
          <div className="stack" style={{ marginTop: 12 }}>
            <div className="row">
              <label className="grow">
                Title
                <input name="title" maxLength={200} required />
              </label>
              <label>
                Kind
                <select name="kind" defaultValue="note">
                  {KINDS.map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </label>
              <label>
                Save to
                <select name="target" defaultValue="personal">
                  {writable.map((s) => (
                    <option key={s.id} value={s.space}>
                      {spaceName(s.space)} ({spaceHint(s.space).toLowerCase()})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              Content (never secrets, tokens or passwords)
              <textarea name="content" maxLength={20000} required />
            </label>
            <div>
              <button type="submit">Save memory</button>
            </div>
          </div>
        </Form>
      </details>
    </>
  );
}
