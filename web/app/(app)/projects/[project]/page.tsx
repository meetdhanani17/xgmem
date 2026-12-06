import Link from "next/link";
import { addRepository, deleteProject, removeProjectMember, removeRepository, renameProject, setCapture, setProjectMember } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, getMe, isAdmin } from "@/lib/api";

type Project = {
  id: string;
  name: string;
  my_role: string | null;
  can_manage: boolean;
  capture_enabled: boolean;
  members: { email: string; name: string | null; role: string }[];
  repositories: { id: string; remote: string }[];
};

export default async function ProjectPage({ params }: { params: Promise<{ project: string }> }) {
  const { project } = await params;
  const [me, p] = await Promise.all([getMe(), api<Project>(`/v1/projects/${encodeURIComponent(project)}`)]);
  const hidden = <input type="hidden" name="project" value={p.id} />;
  return (
    <>
      <p>
        <Link href="/projects">← Projects</Link>
      </p>
      <h1>{p.name}</h1>

      <div className="card">
        <h2>Members</h2>
        <table>
          <tbody>
            {p.members.map((m) => (
              <tr key={m.email}>
                <td>
                  {m.name || m.email}
                  {m.name && <div className="muted small">{m.email}</div>}
                </td>
                <td>
                  {p.can_manage ? (
                    <Form action={setProjectMember} className="inline">
                      {hidden}
                      <input type="hidden" name="email" value={m.email} />
                      <select name="role" defaultValue={m.role}>
                        <option value="member">member</option>
                        <option value="admin">admin</option>
                      </select>
                      <button type="submit" className="secondary">Save</button>
                    </Form>
                  ) : (
                    m.role
                  )}
                </td>
                <td style={{ textAlign: "right" }}>
                  {p.can_manage && (
                    <Form action={removeProjectMember} confirm={`Remove ${m.email} from ${p.name}?`} className="inline">
                      {hidden}
                      <input type="hidden" name="email" value={m.email} />
                      <button type="submit" className="danger">Remove</button>
                    </Form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {p.can_manage && (
          <Form action={setProjectMember}>
            {hidden}
            <div className="row" style={{ marginTop: 12 }}>
              <label className="grow">
                Add an organization member by email
                <input name="email" type="email" required />
              </label>
              <label>
                Role
                <select name="role" defaultValue="member">
                  <option value="member">member</option>
                  <option value="admin">admin</option>
                </select>
              </label>
              <button type="submit">Add</button>
            </div>
          </Form>
        )}
      </div>

      <div className="card">
        <h2>Repositories</h2>
        <p className="muted small">Agents working in a linked repository get this project's memories automatically.</p>
        {p.repositories.length === 0 && <p className="muted">No repositories linked.</p>}
        <table>
          <tbody>
            {p.repositories.map((r) => (
              <tr key={r.id}>
                <td>
                  <code>{r.remote}</code>
                </td>
                <td style={{ textAlign: "right" }}>
                  {p.can_manage && (
                    <Form action={removeRepository} confirm={`Unlink ${r.remote}?`} className="inline">
                      {hidden}
                      <input type="hidden" name="id" value={r.id} />
                      <button type="submit" className="danger">Unlink</button>
                    </Form>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {p.can_manage && (
          <Form action={addRepository}>
            {hidden}
            <div className="row" style={{ marginTop: 12 }}>
              <label className="grow">
                Git remote
                <input name="remote" placeholder="git@github.com:org/repo.git" required />
              </label>
              <button type="submit">Link repository</button>
            </div>
          </Form>
        )}
      </div>

      {p.can_manage && (
        <div className="card">
          <h2>Automatic capture</h2>
          <p className="muted small">When on, agent plugins send this project&apos;s sessions to the server, which extracts memories into the inbox for review. Explicit saves over MCP always work.</p>
          <Form action={setCapture}>
            {hidden}
            <div className="row">
              <label className="row" style={{ gap: 6 }}>
                <input type="checkbox" name="capture" defaultChecked={p.capture_enabled} style={{ width: "auto" }} />
                Capture sessions for this project
              </label>
              <button type="submit" className="secondary">Save</button>
            </div>
          </Form>
        </div>
      )}

      {p.can_manage && (
        <div className="card">
          <h2>Rename</h2>
          <Form action={renameProject}>
            {hidden}
            <div className="row">
              <label className="grow">
                Name
                <input name="name" defaultValue={p.name} maxLength={200} required />
              </label>
              <button type="submit" className="secondary">Rename</button>
            </div>
          </Form>
        </div>
      )}

      {isAdmin(me) && (
        <div className="card danger-zone">
          <h2>Delete project</h2>
          <p className="muted small">Deletes the project and every memory in it. This cannot be undone.</p>
          <Form action={deleteProject} confirm={`Delete ${p.name} and all its memories permanently?`}>
            {hidden}
            <div className="row">
              <label className="grow">
                Type <strong>{p.name}</strong> to confirm
                <input name="confirm" required autoComplete="off" />
              </label>
              <button type="submit" className="danger">Delete project</button>
            </div>
          </Form>
        </div>
      )}
    </>
  );
}
