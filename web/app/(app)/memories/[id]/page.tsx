import Link from "next/link";
import { forgetMemory, separateMemory } from "@/app/actions";
import { Form } from "@/components/Form";
import { api } from "@/lib/api";
import { spaceHint, spaceName } from "@/lib/spaces";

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
  confirmed_at: string | null;
  merged_into: string | null;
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
          {m.status === "superseded" && <span className="tag">{m.merged_into ? "merged duplicate" : "old version"}</span>}
        </div>
        <div className="row small" style={{ gap: 6, margin: "8px 0 12px" }}>
          <span className="tag blue" title={spaceHint(m.space)}>{spaceName(m.space)}</span>
          <span className="tag">{m.kind}</span>
          <span className="tag">{m.origin.toLowerCase().replace("_", " ")}</span>
        </div>
        <div className="body">{m.content}</div>
        <p className="small muted" style={{ marginTop: 12 }}>
          {m.created_by ?? "unknown"} · {new Date(m.created_at).toLocaleString()}
          {m.confirmed_at && ` · confirmed ${new Date(m.confirmed_at).toLocaleDateString()}`}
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
          {m.merged_into && <Link href={`/memories/${m.merged_into}`}>Merged into this memory →</Link>}
        </p>
      </div>

      {(m.merged_into || m.superseded_by) && (
        <div className="card between">
          <div>
            <strong>Not the same thing?</strong>
            <p className="muted small">Makes this its own current memory again. The newer one stays, and the two are never merged again.</p>
          </div>
          <Form action={separateMemory}>
            <input type="hidden" name="id" value={m.id} />
            <button type="submit" className="secondary">Restore this memory</button>
          </Form>
        </div>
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
