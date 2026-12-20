"use client";
import { useTransition } from "react";
import { logout } from "@/app/actions";
import { clearSecrets } from "@/lib/secureStore";

/** Signs out, first erasing what this device remembers for the dashboard (encrypted Playground keys). */
export function SignOut() {
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      className="secondary"
      disabled={pending}
      onClick={() =>
        start(async () => {
          await clearSecrets().catch(() => {});
          await logout();
        })
      }
    >
      Sign out
    </button>
  );
}
