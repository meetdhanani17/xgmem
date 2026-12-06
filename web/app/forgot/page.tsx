import Link from "next/link";
import { forgotPassword } from "@/app/actions";
import { Form } from "@/components/Form";

export default function ForgotPage() {
  return (
    <div className="auth">
      <div className="card">
        <h1>Reset your password</h1>
        <p className="muted">Enter your account email. We send you a link to choose a new password.</p>
        <Form action={forgotPassword}>
          <div className="stack">
            <label>
              Email
              <input name="email" type="email" autoComplete="email" required autoFocus />
            </label>
            <button type="submit">Send reset link</button>
          </div>
        </Form>
        <p className="muted small" style={{ marginTop: 12 }}>
          Remembered it? <Link href="/login">Sign in</Link>
        </p>
      </div>
    </div>
  );
}
