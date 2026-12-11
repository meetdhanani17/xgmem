import Link from "next/link";
import { approveMemory, rejectMemory } from "@/app/actions";
import { Form } from "@/components/Form";
import { api } from "@/lib/api";
import { spaceHint, spaceName } from "@/lib/spaces";

type Pending = { id: string; title: string; content: string; kind: string; source_agent: string | null; source_repo: string | null; created_at: string; space: string };

export default async function InboxPage() {
  const items = await api<Pending[]>("/v1/inbox");
  return (
    <>
      <h1>Inbox</h1>
      <p className="muted">
        Memories extracted automatically from AI assistant conversations. They are not searchable until approved. Approve the ones worth keeping and reject the
        rest.
      </p>
      {items.length === 0 && <div className="card muted">Nothing waiting for review.</div>}
      {items.map((m) => (
        <div className="card" key={m.id}>
          <div className="row small" style={{ gap: 6, marginBottom: 8 }}>
            <span className="tag blue" title={spaceHint(m.space)}>
              {spaceName(m.space)}
            </span>
            <span className="tag">{m.kind}</span>
            <span className="muted">
              {new Date(m.created_at).toLocaleString()}
              {m.source_agent && ` · via ${m.source_agent}`}
              {m.source_repo && ` · ${m.source_repo}`}
            </span>
          </div>
          <Link href={`/memories/${m.id}`}>
            <strong>{m.title}</strong>
          </Link>
          <div className="body" style={{ margin: "6px 0 12px" }}>
            {m.content}
          </div>
          <div className="row">
            <Form action={approveMemory} className="inline">
              <input type="hidden" name="id" value={m.id} />
              <button type="submit">Approve</button>
            </Form>
            <Form action={rejectMemory} className="inline">
              <input type="hidden" name="id" value={m.id} />
              <button type="submit" className="secondary">Reject</button>
            </Form>
          </div>
        </div>
      ))}
    </>
  );
}
