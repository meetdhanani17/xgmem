import { createToken, revokeApp, revokeToken } from "@/app/actions";
import Link from "next/link";
import { Form } from "@/components/Form";
import { api } from "@/lib/api";

type Token = { id: string; name: string; created_at: string; last_used_at: string | null };
type App = { id: string; name: string; connected_at: string; last_used_at: string | null };

export default async function TokensPage() {
  const [tokens, apps] = await Promise.all([api<Token[]>("/v1/tokens"), api<App[]>("/v1/oauth/apps")]);
  return (
    <>
      <h1>API tokens</h1>
      <div className="card">
        <h2>Create a token</h2>
        <p className="muted">
          A token gives an agent the full setup: the Claude Code plugin or the Codex and Cursor hooks, which load memory at session start
          and capture every session automatically, on top of the memory tools. Create one per machine; agents using it act as you and
          see exactly what you can see.
        </p>
        <p className="muted">
          Only need the memory tools, or using ChatGPT, Claude.ai or grok.com? <Link href="/connect">Connect</Link> signs in without a
          token. Apps connected that way are listed below.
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
        <p className="muted small">
          The new token comes with a setup prompt: paste it into your agent, opened in a project, and it installs FlashMemory, adds the memory
          rules and saves the project's first memories. For more projects on the same machine, use the prompts on{" "}
          <Link href="/connect">Connect</Link>.
        </p>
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
