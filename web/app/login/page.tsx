import Link from "next/link";
import { login } from "@/app/actions";
import { Form } from "@/components/Form";
import { MemoryFlow } from "@/components/MemoryFlow";
import { signupOpen } from "@/lib/api";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ expired?: string; next?: string }> }) {
  const [{ expired, next }, open] = await Promise.all([searchParams, signupOpen()]);
  return (
    <div className="auth split">
      <div className="card">
        <h1>Sign in to FlashMemory</h1>
        {expired && <p className="msg error">Your session ended. Sign in again.</p>}
        <Form action={login}>
          <div className="stack">
            {next && <input type="hidden" name="next" value={next} />}
            <label>
              Email
              <input name="email" type="email" autoComplete="email" required autoFocus />
            </label>
            <div className="field">
              <div className="field-head">
                <label htmlFor="password">Password</label>
                <Link href="/forgot" className="small">
                  Forgot password?
                </Link>
              </div>
              <input id="password" name="password" type="password" autoComplete="current-password" required />
            </div>
            <button type="submit">Sign in</button>
          </div>
        </Form>
        <p className="muted small" style={{ marginTop: 16 }}>
          {open ? (
            <>
              No account? <Link href="/signup">Create one</Link>
            </>
          ) : (
            "No account? Ask an organization admin for an invite link."
          )}
        </p>
      </div>
      <MemoryFlow />
    </div>
  );
}
