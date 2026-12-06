import { createToken, revokeApp, revokeToken } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, publicApiUrl } from "@/lib/api";

type Token = { id: string; name: string; created_at: string; last_used_at: string | null };
type App = { id: string; name: string; connected_at: string; last_used_at: string | null };

export default async function TokensPage() {
  const [tokens, apps] = await Promise.all([api<Token[]>("/v1/tokens"), api<App[]>("/v1/oauth/apps")]);
  return (
    <>
      <h1>API tokens</h1>
      <div className="card">
        <h2>Connect an agent</h2>
        <p className="muted">
          Create one token per machine or agent. Claude Code, Codex and Cursor connect to <code>{publicApiUrl()}/mcp</code> with it and
          act as you: they see exactly what you can see.
        </p>
        <p className="muted">
          ChatGPT, grok.com and Claude.ai don't take a token: add <code>{publicApiUrl()}/mcp</code> as a custom connector there and sign in
          when asked. Connected apps are listed below.
        </p>
        <Form action={createToken}>
          <div className="row">
            <label className="grow">
              Token name
              <input name="name" placeholder="e.g. laptop – claude code" maxLength={200} required />
            </label>
            <button type="submit">Create token</button>
          </div>
        </Form>
      </div>
      <div className="card">
        <h2>Your tokens</h2>
        {tokens.length === 0 ? (
          <p className="muted">No tokens yet.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Created</th>
                <th>Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td>{new Date(t.created_at).toLocaleDateString()}</td>
                  <td>{t.last_used_at ? new Date(t.last_used_at).toLocaleString() : <span className="muted">never</span>}</td>
                  <td style={{ textAlign: "right" }}>
                    <Form action={revokeToken} confirm={`Revoke "${t.name}"? Agents using it stop working immediately.`} className="inline">
                      <input type="hidden" name="id" value={t.id} />
                      <button type="submit" className="danger">Revoke</button>
                    </Form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="card">
        <h2>Connected apps</h2>
        {apps.length === 0 ? (
          <p className="muted">No apps connected. Apps you approve (ChatGPT, grok.com, Claude.ai) appear here.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>App</th>
                <th>Connected</th>
                <th>Last used</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {apps.map((a) => (
                <tr key={a.id}>
                  <td>{a.name}</td>
                  <td>{new Date(a.connected_at).toLocaleDateString()}</td>
                  <td>{a.last_used_at ? new Date(a.last_used_at).toLocaleString() : <span className="muted">never</span>}</td>
                  <td style={{ textAlign: "right" }}>
                    <Form action={revokeApp} confirm={`Disconnect ${a.name}? It loses access immediately.`} className="inline">
                      <input type="hidden" name="id" value={a.id} />
                      <button type="submit" className="danger">Disconnect</button>
                    </Form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
