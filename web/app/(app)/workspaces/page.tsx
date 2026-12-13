import Link from "next/link";
import { createProject } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, getMe, isAdmin } from "@/lib/api";

type Workspace = { id: string; name: string; created_at: string; my_role: string | null; members: number; repositories: number };

export default async function WorkspacesPage() {
  const [me, projects] = await Promise.all([getMe(), api<Workspace[]>("/v1/projects")]);
  return (
    <>
      <h1>Workspaces</h1>
      <p className="muted">A workspace keeps the memories of one client, campaign, deal pipeline, team, product or codebase together, shared with its members only.</p>
      {isAdmin(me) && (
        <div className="card">
          <Form action={createProject}>
            <div className="row">
              <label className="grow">
                New workspace
                <input name="name" placeholder="acme-rebrand · q3-enterprise-deals · hiring-2026 · payments-api" maxLength={200} required />
              </label>
              <button type="submit">Create workspace</button>
            </div>
          </Form>
          <p className="muted small" style={{ marginTop: 8 }}>
            You become its admin. Organization admins don't see a workspace's memories unless they are members of it.
          </p>
        </div>
      )}
      <div className="card">
        {projects.length === 0 ? (
          <p className="muted">You are not in any workspace yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Workspace</th>
                <th>Your role</th>
                <th>Members</th>
                <th>Linked repos</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link href={`/workspaces/${p.id}`}>{p.name}</Link>
                  </td>
                  <td>{p.my_role ?? <span className="muted">not a member</span>}</td>
                  <td>{p.members}</td>
                  <td>{p.repositories}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
