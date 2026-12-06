import Link from "next/link";
import { createProject } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, getMe, isAdmin } from "@/lib/api";

type Project = { id: string; name: string; created_at: string; my_role: string | null; members: number; repositories: number };

export default async function ProjectsPage() {
  const [me, projects] = await Promise.all([getMe(), api<Project[]>("/v1/projects")]);
  return (
    <>
      <h1>Projects</h1>
      {isAdmin(me) && (
        <div className="card">
          <Form action={createProject}>
            <div className="row">
              <label className="grow">
                New project
                <input name="name" placeholder="payments-api" maxLength={200} required />
              </label>
              <button type="submit">Create project</button>
            </div>
          </Form>
          <p className="muted small" style={{ marginTop: 8 }}>
            You become its admin. Organization admins don't see project memories unless they are project members.
          </p>
        </div>
      )}
      <div className="card">
        {projects.length === 0 ? (
          <p className="muted">You are not in any project yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Project</th>
                <th>Your role</th>
                <th>Members</th>
                <th>Repositories</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link href={`/projects/${p.id}`}>{p.name}</Link>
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
