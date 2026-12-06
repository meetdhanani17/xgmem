import Link from "next/link";
import { redirect } from "next/navigation";
import { api, getMe, isAdmin } from "@/lib/api";

type Entry = { id: number; at: string; action: string; target_id: string | null; detail: Record<string, unknown> | null; actor: string | null };

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ before?: string }> }) {
  const me = await getMe();
  if (!isAdmin(me)) redirect("/memories");
  const { before } = await searchParams;
  const entries = await api<Entry[]>(`/v1/admin/audit?limit=50${before ? `&before=${encodeURIComponent(before)}` : ""}`);
  return (
    <>
      <h1>Audit log</h1>
      <p className="muted">Who did what, by id. Memory content and search text are never recorded.</p>
      <div className="card">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>Action</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.id}>
                <td className="small">{new Date(e.at).toLocaleString()}</td>
                <td className="small">{e.actor ?? <span className="muted">deleted user</span>}</td>
                <td>
                  <code>{e.action}</code>
                </td>
                <td className="small muted" style={{ wordBreak: "break-all" }}>
                  {e.detail ? JSON.stringify(e.detail) : (e.target_id ?? "")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {entries.length === 0 && <p className="muted">No entries.</p>}
      </div>
      <p>
        {before && <Link href="/audit">Newest</Link>}
        {before && entries.length === 50 && " · "}
        {entries.length === 50 && <Link href={`/audit?before=${entries[entries.length - 1].id}`}>Older →</Link>}
      </p>
    </>
  );
}
