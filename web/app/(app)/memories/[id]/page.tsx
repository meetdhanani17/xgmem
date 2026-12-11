import Link from "next/link";
import { forgetMemory, updateMemory } from "@/app/actions";
import { Form } from "@/components/Form";
import { api } from "@/lib/api";
import { kindsWith, spaceHint, spaceName } from "@/lib/spaces";

type Memory = {
  id: string;
  title: string;
  content: string;
  kind: string;
  origin: string;
  status: "active" | "superseded";
  supersedes_id: string | null;
  superseded_by: string | null;
  source_agent: string | null;
  source_repo: string | null;
  created_by: string | null;
  created_at: string;
  space: string;
  source_document: { id: string; filename: string } | null;
};


export default async function MemoryPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const m = await api<Memory>(`/v1/memories/${id}`);
  return (
    <>
      <p>
        <Link href="/memories">← Memories</Link>
      </p>
      <div className="card">
        <div className="between">
          <h1 style={{ margin: 0 }}>{m.title}</h1>
          {m.status === "superseded" && <span className="tag">old version</span>}
        </div>
        <div className="row small" style={{ gap: 6, margin: "8px 0 12px" }}>
          <span className="tag blue" title={spaceHint(m.space)}>{spaceName(m.space)}</span>
          <span className="tag">{m.kind}</span>
          <span className="tag">{m.origin.toLowerCase().replace("_", " ")}</span>
        </div>
        <div className="body">{m.content}</div>
        <p className="small muted" style={{ marginTop: 12 }}>
          {m.created_by ?? "unknown"} · {new Date(m.created_at).toLocaleString()}
          {m.source_agent && m.source_agent !== "document" && ` · via ${m.source_agent}`}
          {m.source_repo && ` · ${m.source_repo}`}
          {m.source_document && (
            <>
              {" · from "}
              <Link href={`/documents/${m.source_document.id}`}>{m.source_document.filename}</Link>
            </>
          )}
        </p>
        <p className="small">
          {m.supersedes_id && <Link href={`/memories/${m.supersedes_id}`}>← Previous version</Link>}
          {m.supersedes_id && m.superseded_by && " · "}
          {m.superseded_by && <Link href={`/memories/${m.superseded_by}`}>Newer version →</Link>}
        </p>
      </div>

      {m.status === "active" && (
        <details className="card">
          <summary>
            <strong>Edit</strong> <span className="muted small">(saves a new version; this one stays in history)</span>
          </summary>
          <Form action={updateMemory}>
            <input type="hidden" name="id" value={m.id} />
            <div className="stack" style={{ marginTop: 12 }}>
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
              <div>
                <button type="submit">Save new version</button>
              </div>
            </div>
          </Form>
        </details>
      )}

      <div className="card danger-zone between">
        <div>
          <strong>Forget</strong>
          <p className="muted small">Permanently deletes this memory and all its versions.</p>
        </div>
        <Form action={forgetMemory} confirm="Permanently delete this memory and every version of it?">
          <input type="hidden" name="id" value={m.id} />
          <button type="submit" className="danger">Forget memory</button>
        </Form>
      </div>
    </>
  );
}
