import Link from "next/link";
import { login } from "@/app/actions";
import { Form } from "@/components/Form";
import { signupOpen } from "@/lib/api";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ expired?: string }> }) {
  const [{ expired }, open] = await Promise.all([searchParams, signupOpen()]);
  return (
    <div className="auth">
      <div className="card">
        <h1>Sign in to xgmem</h1>
        {expired && <p className="msg error">Your session ended. Sign in again.</p>}
        <Form action={login}>
          <div className="stack">
            <label>
              Email
              <input name="email" type="email" autoComplete="email" required autoFocus />
            </label>
            <label>
              Password
              <input name="password" type="password" autoComplete="current-password" required />
            </label>
            <button type="submit">Sign in</button>
          </div>
        </Form>
        <p className="small" style={{ marginTop: 12 }}>
          <Link href="/forgot">Forgot your password?</Link>
        </p>
        <p className="muted small">
          {open ? (
            <>
              No account? <Link href="/signup">Create one</Link>
            </>
          ) : (
            "No account? Ask an organization admin for an invite link."
          )}
        </p>
      </div>
    </div>
  );
}
