import { decideOAuth } from "@/app/actions";
import { api, ApiError, getMe } from "@/lib/api";

/** Where an app (ChatGPT, grok.com, Claude.ai) sends you to approve its access to your memory. */
export default async function ConsentPage({ searchParams }: { searchParams: Promise<{ request?: string }> }) {
  const { request = "" } = await searchParams;
  const next = `/oauth/consent?request=${encodeURIComponent(request)}`;
  let app: { client: string; redirectHost: string };
  try {
    app = await api(`/v1/oauth/requests/${encodeURIComponent(request)}`, { next });
  } catch (e) {
    if (!(e instanceof ApiError)) throw e; // redirects to sign-in propagate
    return (
      <div className="auth">
        <div className="card">
          <h1>Can't connect this app</h1>
          <p className="msg error">{e.message}</p>
        </div>
      </div>
    );
  }
  const me = await getMe();
  return (
    <div className="auth">
      <div className="card">
        <h1>Connect {app.client} to FlashMemory?</h1>
        <p>
          <strong>{app.client}</strong> wants to use your FlashMemory memory as <strong>{me.email}</strong> in <strong>{me.organization}</strong>.
        </p>
        <p className="muted small">
          It will be able to search, save, update and delete memories you can access, through the same tools your coding agents use. You can
          disconnect it any time on the API tokens page.
        </p>
        <p>
          You'll be sent back to <strong>{app.redirectHost}</strong>. Only allow if that is the app you are connecting: the name above is
          chosen by the app itself.
        </p>
        <form action={decideOAuth} className="row" style={{ marginTop: 16 }}>
          <input type="hidden" name="request" value={request} />
          <button type="submit" name="decision" value="approve">Allow</button>
          <button type="submit" name="decision" value="deny" className="secondary">Deny</button>
        </form>
      </div>
    </div>
  );
}
