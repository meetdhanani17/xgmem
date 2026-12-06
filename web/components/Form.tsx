"use client";
import { useActionState, useState } from "react";
import type { State } from "@/app/actions";

/** A form bound to a server action: disables while pending, shows the result, and asks before
 * destructive actions when `confirm` is set. */
export function Form({
  action,
  children,
  confirm,
  className,
  id,
}: {
  action: (prev: State, f: FormData) => Promise<State>;
  children: React.ReactNode;
  confirm?: string;
  className?: string;
  /** Lets a button elsewhere submit this form via its `form` attribute. */
  id?: string;
}) {
  const [state, formAction, pending] = useActionState(action, null);
  return (
    <form id={id} action={formAction} className={className} onSubmit={(e) => confirm && !window.confirm(confirm) && e.preventDefault()}>
      <fieldset disabled={pending}>{children}</fieldset>
      {state?.error && <p className="msg error">{state.error}</p>}
      {state?.ok && <p className="msg ok">{state.ok}</p>}
      {state?.secret && <Copy label={state.secret.label} value={state.secret.value} />}
      {state?.snippets?.map((x) => <Copy key={x.label} label={x.label} value={x.code} />)}
    </form>
  );
}

export function Copy({ label, value }: { label: string; value: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="copy">
      <div className="copy-head">
        <span>{label}</span>
        <button
          type="button"
          className="link"
          onClick={() => navigator.clipboard.writeText(value).then(() => setDone(true))}
        >
          {done ? "Copied" : "Copy"}
        </button>
      </div>
      <pre>{value}</pre>
    </div>
  );
}
