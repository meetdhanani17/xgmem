import { redirect } from "next/navigation";
import { addMember, reinviteMember, removeMember, setMemberRole } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, getMe, isAdmin } from "@/lib/api";

type Member = { email: string; name: string | null; role: string; active: boolean; joined_at: string };

export default async function MembersPage() {
  const me = await getMe();
  if (!isAdmin(me)) redirect("/memories");
  const members = await api<Member[]>("/v1/admin/users");
  const roles = me.role === "owner" ? ["member", "admin", "owner"] : ["member", "admin"];
  return (
    <>
      <h1>Members</h1>
      <div className="card">
        <h2>Invite someone</h2>
        <Form action={addMember}>
          <div className="row">
            <label className="grow">
              Email
              <input name="email" type="email" required />
            </label>
            <label className="grow">
              Name (optional)
              <input name="name" />
            </label>
            <label>
              Role
              <select name="role" defaultValue="member">
                {roles.map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <button type="submit">Invite</button>
          </div>
        </Form>
        <p className="muted small" style={{ marginTop: 8 }}>
          You get a one-time link to send them. Members only see the workspaces they are added to.
        </p>
      </div>

      <div className="card">
        <table>
          <thead>
            <tr>
              <th>Member</th>
              <th>Role</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const locked = m.role === "owner" && me.role !== "owner";
              return (
                <tr key={m.email}>
                  <td>
                    {m.name || m.email}
                    {m.name && <div className="muted small">{m.email}</div>}
                  </td>
                  <td>
                    {locked ? (
                      m.role
                    ) : (
                      <Form action={setMemberRole} className="inline">
                        <input type="hidden" name="email" value={m.email} />
                        <select name="role" defaultValue={m.role}>
                          {roles.map((r) => (
                            <option key={r}>{r}</option>
                          ))}
                        </select>
                        <button type="submit" className="secondary">Save</button>
                      </Form>
                    )}
                  </td>
                  <td>{m.active ? <span className="tag">active</span> : <span className="tag blue">invited</span>}</td>
                  <td style={{ textAlign: "right" }}>
                    {!locked && (
                      <div className="row" style={{ justifyContent: "end", alignItems: "start" }}>
                        <Form action={reinviteMember} className="inline">
                          <input type="hidden" name="email" value={m.email} />
                          <button type="submit" className="secondary" title="New set-password link (also resets a forgotten password)">
                            {m.active ? "Reset password" : "New invite link"}
                          </button>
                        </Form>
                        {m.role !== "owner" && m.email !== me.email && (
                          <Form action={removeMember} confirm={`Remove ${m.email} from the organization? Their tokens stop working.`} className="inline">
                            <input type="hidden" name="email" value={m.email} />
                            <button type="submit" className="danger">Remove</button>
                          </Form>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}
