import Link from "next/link";
import { signup } from "@/app/actions";
import { Form } from "@/components/Form";
import { signupOpen } from "@/lib/api";

export default async function SignupPage() {
  if (!(await signupOpen()))
    return (
      <div className="auth">
        <div className="card">
          <h1>Sign-up is closed</h1>
          <p className="muted">This server only adds people by invite. Ask an organization admin for an invite link.</p>
          <Link href="/login">Go to sign in</Link>
        </div>
      </div>
    );
  return (
    <div className="auth">
      <div className="card">
        <h1>Create your account</h1>
        <p className="muted">You get your own organization. Create a workspace for each client, campaign, team or product and invite the people you share it with.</p>
        <Form action={signup}>
          <div className="stack">
            <label>
              Email
              <input name="email" type="email" autoComplete="email" required autoFocus />
            </label>
            <label>
              Your name
              <input name="name" autoComplete="name" maxLength={200} />
            </label>
            <label>
              Workspace name (optional)
              <input name="workspace" placeholder="e.g. Acme or your name" maxLength={200} />
            </label>
            <button type="submit">Send confirmation link</button>
          </div>
        </Form>
        <p className="muted small" style={{ marginTop: 12 }}>
          Already have an account? <Link href="/login">Sign in</Link>
        </p>
      </div>
    </div>
  );
}
