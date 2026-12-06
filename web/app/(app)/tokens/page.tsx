import { createToken, revokeToken } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, publicApiUrl } from "@/lib/api";

type Token = { id: string; name: string; created_at: string; last_used_at: string | null };

export default async function TokensPage() {
  const tokens = await api<Token[]>("/v1/tokens");
  return (
    <>
      <h1>API tokens</h1>
      <div className="card">
        <h2>Connect an agent</h2>
        <p className="muted">
          Create one token per machine or agent. Claude Code, Codex and Cursor connect to <code>{publicApiUrl()}/mcp</code> with it and
          act as you: they see exactly what you can see.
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
    </>
  );
}
