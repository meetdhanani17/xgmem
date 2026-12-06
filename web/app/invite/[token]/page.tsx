import Link from "next/link";
import { acceptInvite } from "@/app/actions";
import { Form } from "@/components/Form";
import { api, ApiError } from "@/lib/api";

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  let invite: { email: string; name: string | null; organization: string; active: boolean };
  try {
    invite = await api(`/v1/auth/invite/${encodeURIComponent(token)}`, { anonymous: true });
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return (
      <div className="auth">
        <div className="card">
          <h1>Link not valid</h1>
          <p className="muted">{e.message}</p>
          <Link href="/login">Go to sign in</Link>
        </div>
      </div>
    );
  }
  return (
    <div className="auth">
      <div className="card">
        <h1>{invite.active ? "Choose a new password" : `Join ${invite.organization}`}</h1>
        <p className="muted">
          {invite.active ? "New password" : "Set a password"} for <strong>{invite.email}</strong>.{invite.active && " This signs you out everywhere else."}
        </p>
        <Form action={acceptInvite}>
          <input type="hidden" name="token" value={token} />
          <div className="stack">
            <label>
              Your name
              <input name="name" defaultValue={invite.name ?? ""} autoComplete="name" />
            </label>
            <label>
              Password (at least 10 characters)
              <input name="password" type="password" minLength={10} autoComplete="new-password" required />
            </label>
            <label>
              Repeat password
              <input name="confirm" type="password" minLength={10} autoComplete="new-password" required />
            </label>
            <button type="submit">Save password and sign in</button>
          </div>
        </Form>
      </div>
    </div>
  );
}
