import Link from "next/link";
import { uploadDocument } from "@/app/actions";
import { AutoRefresh } from "@/components/AutoRefresh";
import { Form } from "@/components/Form";
import { api, getMe, isAdmin } from "@/lib/api";
import { type DocumentImport, progress, running, size, uploadMaxMb } from "@/lib/documents";
import { isWorkspace, type Space, spaceHint, spaceName } from "@/lib/spaces";

export default async function DocumentsPage({ searchParams }: { searchParams: Promise<{ workspace?: string }> }) {
  const { workspace } = await searchParams;
  const [me, spaces, imports, status] = await Promise.all([
    getMe(),
    api<Space[]>("/v1/spaces"),
    api<DocumentImport[]>("/v1/documents"),
    api<{ extraction: boolean }>("/v1/knowledge/status"),
  ]);
  // Organization-wide memory is curated by admins; workspaces you can see are ones you belong to.
  const targets = [
    ...spaces.filter(isWorkspace).sort((a, b) => spaceName(a.space).localeCompare(spaceName(b.space))),
    ...spaces.filter((s) => s.space === "personal"),
    ...spaces.filter((s) => s.space === "organization" && isAdmin(me)),
  ];
  const preferred = targets.find((s) => workspace && s.name === workspace) ?? targets[0];

  return (
    <>
      <h1>Documents</h1>
      <p className="muted">
        Import a document and FlashMemory reads it for you: it pulls out the facts, people, decisions, rules and tasks worth remembering and saves them as memories,
        which also feed the <Link href="/knowledge">knowledge graph</Link>. Your assistants find them like any other memory.
      </p>

      <div className="card">
        <h2>Import a document</h2>
        {!status.extraction ? (
          <p className="muted">
            Importing needs an LLM on the server. An administrator turns it on by setting <code>OPENROUTER_API_KEY</code>.
          </p>
        ) : (
          <Form action={uploadDocument}>
            <div className="row">
              <label className="grow">
                File (PDF, Word .docx or .doc, .txt or .md; up to {uploadMaxMb()} MB)
                <input type="file" name="file" accept=".pdf,.docx,.doc,.txt,.md,.markdown,application/pdf,text/plain,text/markdown" required />
              </label>
              <label>
                Save memories to
                <select name="target" defaultValue={preferred?.space}>
                  {targets.map((s) => (
                    <option key={s.id} value={s.space}>
                      {spaceName(s.space)} ({spaceHint(s.space).toLowerCase()})
                    </option>
                  ))}
                </select>
              </label>
              <button type="submit">Import</button>
            </div>
            <p className="muted small" style={{ marginTop: 8 }}>
              Passwords, keys and tokens are removed before the text is read. The file itself is not kept: only the memories taken from it.
            </p>
          </Form>
        )}
      </div>

      <AutoRefresh active={imports.some(running)} />
      <div className="card">
        <h2>Your imports</h2>
        {imports.length === 0 ? (
          <p className="muted">Nothing imported yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>File</th>
                <th>Saved to</th>
                <th>Status</th>
                <th>Memories</th>
                <th>Imported</th>
              </tr>
            </thead>
            <tbody>
              {imports.map((d) => (
                <tr key={d.id}>
                  <td>
                    <Link href={`/documents/${d.id}`}>{d.filename}</Link>
                    <div className="small muted">
                      {d.format.toUpperCase()} · {size(d.bytes)}
                      {d.truncated && " · only the start was read"}
                    </div>
                  </td>
                  <td>{d.space ? spaceName(d.space) : <span className="muted">no longer accessible</span>}</td>
                  <td>
                    <span className={`tag ${d.status === "done" ? "ok" : d.status === "failed" ? "bad" : ""}`}>{progress(d)}</span>
                  </td>
                  <td>{d.status === "pending" && d.saved === 0 ? <span className="muted">–</span> : d.saved}</td>
                  <td className="small muted">{new Date(d.created_at).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
