import { NavLink } from "@/components/NavLink";
import { logout, switchOrg } from "@/app/actions";
import { api, getMe, isAdmin } from "@/lib/api";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const [me, orgs] = await Promise.all([getMe(), api<{ id: string; name: string; role: string }[]>("/v1/orgs")]);
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand">xgmem</div>
        {orgs.length > 1 ? (
          <form action={switchOrg} className="stack">
            <select name="organizationId" defaultValue={me.organization_id} aria-label="Organization">
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
            <button type="submit" className="secondary">Switch organization</button>
          </form>
        ) : (
          <div className="muted">{me.organization}</div>
        )}
        <nav className="nav">
          <NavLink href="/memories">Memories</NavLink>
          <NavLink href="/inbox">Inbox</NavLink>
          <NavLink href="/documents">Documents</NavLink>
          <NavLink href="/workspaces">Workspaces</NavLink>
          <NavLink href="/knowledge">Knowledge</NavLink>
          <NavLink href="/playground">Playground</NavLink>
          <NavLink href="/connect">Connect</NavLink>
          <NavLink href="/tokens">API tokens</NavLink>
          {isAdmin(me) && (
            <>
              <span className="label">Admin</span>
              <NavLink href="/members">Members</NavLink>
              <NavLink href="/audit">Audit log</NavLink>
            </>
          )}
          <span className="label">Account</span>
          <NavLink href="/settings">Settings</NavLink>
        </nav>
        <div className="foot">
          <div className="small">
            <div>{me.name || me.email}</div>
            <div className="muted">
              {me.email} · {me.role}
            </div>
          </div>
          <form action={logout}>
            <button type="submit" className="secondary">Sign out</button>
          </form>
        </div>
      </aside>
      <main>{children}</main>
    </div>
  );
}
