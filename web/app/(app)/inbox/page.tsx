import { approveMemory, rejectMemory } from "@/app/actions";
import { Form } from "@/components/Form";
import { api } from "@/lib/api";
import { kindsWith, spaceHint, spaceName } from "@/lib/spaces";

type Pending = { id: string; title: string; content: string; kind: string; source_agent: string | null; source_repo: string | null; created_at: string; space: string };


export default async function InboxPage() {
  const items = await api<Pending[]>("/v1/inbox");
  return (
    <>
      <h1>Inbox</h1>
      <p className="muted">
        Memories extracted automatically from AI assistant conversations. They are not searchable until approved. Edit before approving if needed.
      </p>
      {items.length === 0 && <div className="card muted">Nothing waiting for review.</div>}
      {items.map((m) => (
        <div className="card" key={m.id}>
          <div className="row small" style={{ gap: 6, marginBottom: 8 }}>
            <span className="tag blue" title={spaceHint(m.space)}>{spaceName(m.space)}</span>
            <span className="muted">
              {new Date(m.created_at).toLocaleString()}
              {m.source_agent && ` · via ${m.source_agent}`}
              {m.source_repo && ` · ${m.source_repo}`}
            </span>
          </div>
          <Form action={approveMemory}>
            <input type="hidden" name="id" value={m.id} />
            <div className="stack">
              <div className="row">
                <label className="grow">
                  Title
                  <input name="title" defaultValue={m.title} maxLength={200} required />
                </label>
                <label>
                  Kind
                  <select name="kind" defaultValue={m.kind}>
                    {kindsWith(m.kind).map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                Content
                <textarea name="content" defaultValue={m.content} maxLength={20000} required />
              </label>
              <div className="row">
                <button type="submit">Approve</button>
                <button type="submit" form={`reject-${m.id}`} className="secondary">
                  Reject
                </button>
              </div>
            </div>
          </Form>
          {/* Reject is its own form (no fields); its button sits next to Approve above. */}
          <Form action={rejectMemory} id={`reject-${m.id}`}>
            <input type="hidden" name="id" value={m.id} />
          </Form>
        </div>
      ))}
    </>
  );
}
