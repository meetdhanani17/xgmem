import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { api } from "@/lib/api";
import { type DocumentImport, progress, running, size } from "@/lib/documents";
import { spaceName } from "@/lib/spaces";

type Detail = DocumentImport & { memories: { id: string; title: string; kind: string }[] };

export default async function DocumentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const d = await api<Detail>(`/v1/documents/${encodeURIComponent(id)}`);
  const skipped = d.found - d.saved;
  return (
    <>
      <AutoRefresh active={running(d)} />
      <p>
        <Link href="/documents">← Documents</Link>
      </p>
      <h1>{d.filename}</h1>
      <div className="row small" style={{ gap: 6, marginBottom: 20 }}>
        <span className={`tag ${d.status === "done" ? "ok" : d.status === "failed" ? "bad" : ""}`}>{progress(d)}</span>
        <span className="muted">
          {d.format.toUpperCase()} · {size(d.bytes)} · {d.chars.toLocaleString()} characters
          {d.space && ` · saved to ${spaceName(d.space)}`}
        </span>
      </div>
      {d.truncated && <div className="card small">This document is very long: only its first 240,000 characters were read.</div>}
      <div className="card">
        <h2>Memories from this document</h2>
        {d.memories.length === 0 ? (
          <p className="muted">{running(d) ? "Still reading…" : "No new memories: nothing in it was worth saving, or it was already known."}</p>
        ) : (
          <table>
            <tbody>
              {d.memories.map((m) => (
                <tr key={m.id}>
                  <td>
                    <Link href={`/memories/${m.id}`}>{m.title}</Link>
                  </td>
                  <td style={{ textAlign: "right" }}>
                    <span className="tag">{m.kind}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {skipped > 0 && (
          <p className="small muted" style={{ marginTop: 8 }}>
            {skipped} more {skipped === 1 ? "was" : "were"} already known and not saved again.
          </p>
        )}
      </div>
    </>
  );
}
