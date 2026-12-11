// Server-side only. The browser never talks to the xgmem API directly: this app's server holds the
// session in an HttpOnly cookie and forwards it as a bearer credential.
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";

const API = (process.env.XGMEM_API_URL ?? "http://localhost:3000").replace(/\/$/, "");
const COOKIE = "xgmem_session";

/** The public MCP/API address shown in agent setup snippets. */
export const publicApiUrl = () => (process.env.XGMEM_PUBLIC_API_URL ?? API).replace(/\/$/, "");

/** This app's own origin, for invite links. */
export async function webOrigin() {
  if (process.env.XGMEM_WEB_URL) return process.env.XGMEM_WEB_URL.replace(/\/$/, "");
  const h = await headers();
  return `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`;
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** `next`: a path on this site to return to after signing in, when the session is missing or expired. */
type Init = { method?: string; body?: unknown; anonymous?: boolean; next?: string };

export async function api<T = any>(path: string, init: Init = {}): Promise<T> {
  const session = init.anonymous ? undefined : (await cookies()).get(COOKIE)?.value;
  const login = (extra = "") => `/login?${new URLSearchParams({ ...(extra ? { expired: "1" } : {}), ...(init.next ? { next: init.next } : {}) })}`;
  if (!init.anonymous && !session) redirect(login());
  const res = await fetch(API + path, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", ...(session ? { authorization: `Bearer ${session}` } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    cache: "no-store",
  });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !init.anonymous) redirect(login("expired"));
  if (!res.ok) throw new ApiError(res.status, Array.isArray(data?.message) ? data.message.join("; ") : (data?.message ?? res.statusText));
  return data as T;
}

/** Sends a file as the raw request body (the API reads the rest from the query string). */
export async function apiUpload<T = any>(path: string, file: Blob): Promise<T> {
  const session = (await cookies()).get(COOKIE)?.value;
  if (!session) redirect("/login");
  const res = await fetch(API + path, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", authorization: `Bearer ${session}` },
    body: Buffer.from(await file.arrayBuffer()),
    cache: "no-store",
  });
  const data = await res.json().catch(() => null);
  if (res.status === 401) redirect("/login?expired=1");
  if (!res.ok) throw new ApiError(res.status, data?.message ?? res.statusText);
  return data as T;
}

export async function setSession(token: string, expiresAt: string) {
  (await cookies()).set(COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: new Date(expiresAt),
  });
}

export async function clearSession() {
  (await cookies()).delete(COOKIE);
}

export type Me = { id: string; email: string; name: string | null; organization_id: string; organization: string; role: "owner" | "admin" | "member" };
export const getMe = () => api<Me>("/v1/me");
export const isAdmin = (me: Me) => me.role !== "member";

/** Whether the server allows self-service sign-up. False if the server can't be reached. */
export const signupOpen = () =>
  api<{ signup: boolean }>("/v1/auth/options", { anonymous: true }).then((o) => o.signup, () => false);
