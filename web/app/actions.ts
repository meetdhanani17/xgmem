"use server";
// Every mutation the dashboard can make. Each returns a State for <Form> to show; API errors
// become messages, anything else (including redirects) propagates.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  api,
  ApiError,
  apiUpload,
  clearSession,
  publicApiUrl,
  setSession,
  webOrigin,
} from "@/lib/api";
import { uploadMaxMb } from "@/lib/documents";
import { setupPrompt } from "@/lib/setupPrompt";

export type State = {
  error?: string;
  ok?: string;
  secret?: { label: string; value: string };
  snippets?: { label: string; code: string }[];
} | null;

async function act(fn: () => Promise<State | string | void>): Promise<State> {
  try {
    const r = await fn();
    revalidatePath("/", "layout");
    return typeof r === "string" ? { ok: r } : (r ?? { ok: "Saved" });
  } catch (e) {
    if (e instanceof ApiError) return { error: e.message };
    throw e;
  }
}

const s = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;
};

type Session = { session: string; expiresAt: string };

/** Where to go after sign-in: only a path on this site (no open redirect), else the memories page. */
const safeNext = (next: string | undefined) => (next && /^\/(?![/\\])/.test(next) ? next : "/memories");

// ---------- auth ----------

export async function login(_: State, f: FormData) {
  return act(async () => {
    const r = await api<Session>("/v1/auth/login", {
      method: "POST",
      anonymous: true,
      body: { email: s(f, "email"), password: f.get("password") },
    });
    await setSession(r.session, r.expiresAt);
    redirect(safeNext(s(f, "next")));
  });
}

export async function signup(_: State, f: FormData) {
  return act(async () => {
    await api("/v1/auth/signup", {
      method: "POST",
      anonymous: true,
      body: {
        email: s(f, "email"),
        name: s(f, "name"),
        workspace: s(f, "workspace"),
      },
    });
    return {
      ok: "Check your inbox: we sent a link to confirm your email and choose a password. It works once, for 7 days.",
    };
  });
}

export async function forgotPassword(_: State, f: FormData) {
  return act(async () => {
    await api("/v1/auth/forgot", {
      method: "POST",
      anonymous: true,
      body: { email: s(f, "email") },
    });
    return {
      ok: "If an account uses that email, we sent it a link to set a new password. It works once, for 7 days.",
    };
  });
}

export async function acceptInvite(_: State, f: FormData) {
  if (f.get("password") !== f.get("confirm"))
    return { error: "The passwords don't match" };
  return act(async () => {
    const r = await api<Session>("/v1/auth/invite", {
      method: "POST",
      anonymous: true,
      body: {
        token: s(f, "token"),
        password: f.get("password"),
        name: s(f, "name"),
      },
    });
    await setSession(r.session, r.expiresAt);
    redirect("/memories");
  });
}

export async function logout() {
  await api("/v1/auth/logout", { method: "POST" }).catch(() => {});
  await clearSession();
  redirect("/login");
}

export async function switchOrg(f: FormData) {
  const r = await api<Session>("/v1/auth/switch", {
    method: "POST",
    body: { organizationId: s(f, "organizationId") },
  });
  await setSession(r.session, r.expiresAt);
  redirect("/memories");
}

export async function changePassword(_: State, f: FormData) {
  if (f.get("next") !== f.get("confirm"))
    return { error: "The new passwords don't match" };
  return act(async () => {
    await api("/v1/auth/password", {
      method: "PUT",
      body: { current: f.get("current"), next: f.get("next") },
    });
    return "Password changed. Your other sessions were signed out.";
  });
}

// ---------- organization ----------

export async function createOrg(_: State, f: FormData) {
  return act(async () => {
    const org = await api("/v1/orgs", {
      method: "POST",
      body: { name: s(f, "name") },
    });
    const r = await api<Session>("/v1/auth/switch", {
      method: "POST",
      body: { organizationId: org.id },
    });
    await setSession(r.session, r.expiresAt);
    redirect("/memories");
  });
}

export async function renameOrg(_: State, f: FormData) {
  return act(async () => {
    await api("/v1/org", { method: "PATCH", body: { name: s(f, "name") } });
    return "Organization renamed";
  });
}

export async function deleteOrg(_: State, f: FormData) {
  return act(async () => {
    await api("/v1/org", {
      method: "DELETE",
      body: { confirm: s(f, "confirm") ?? "" },
    });
    await clearSession();
    redirect("/login");
  });
}

const inviteSecret = async (token: string) => ({
  label: "Invite link (works once, valid 7 days). Send it to them:",
  value: `${await webOrigin()}/invite/${token}`,
});

export async function addMember(_: State, f: FormData) {
  return act(async () => {
    const r = await api("/v1/admin/users", {
      method: "POST",
      body: { email: s(f, "email"), name: s(f, "name"), role: s(f, "role") },
    });
    return r.invite
      ? { ok: `${r.email} added`, secret: await inviteSecret(r.invite) }
      : `${r.email} is now ${r.role}`;
  });
}

export async function setMemberRole(_: State, f: FormData) {
  return act(async () => {
    await api("/v1/admin/users", {
      method: "POST",
      body: { email: s(f, "email"), role: s(f, "role") },
    });
    return "Role updated";
  });
}

export async function reinviteMember(_: State, f: FormData) {
  return act(async () => {
    const r = await api(
      `/v1/admin/users/${encodeURIComponent(s(f, "email") ?? "")}/invite`,
      { method: "POST" },
    );
    return {
      ok: "New link created. Earlier links no longer work.",
      secret: await inviteSecret(r.invite),
    };
  });
}

export async function removeMember(_: State, f: FormData) {
  return act(async () => {
    await api(`/v1/admin/users/${encodeURIComponent(s(f, "email") ?? "")}`, {
      method: "DELETE",
    });
    return "Removed";
  });
}

// ---------- API tokens ----------

export async function createToken(_: State, f: FormData) {
  return act(async () => {
    const t = await api("/v1/tokens", {
      method: "POST",
      body: { name: s(f, "name") ?? "default" },
    });
    const url = `${publicApiUrl()}/mcp`;
    return {
      ok: "Token created. Copy it now: it is not shown again.",
      secret: { label: "API token", value: t.token },
      snippets: [
        {
          label:
            "Setup prompt: paste into Claude Code, Codex, Cursor or Grok Build, opened in your project. It installs FlashMemory, adds the memory rules and saves the first memories (or use the commands below)",
          code: setupPrompt({ server: publicApiUrl(), token: t.token }),
        },
        {
          label:
            "Claude Code plugin (MCP tools + automatic session capture; use instead of the line below)",
          code: `claude plugin marketplace add meetdhanani17/xgmem --sparse .claude-plugin plugins
claude plugin install flashmemory@flashmemory --config server_url=${publicApiUrl()} --config api_token=${t.token}`,
        },
        {
          label: "Claude Code (MCP tools only)",
          code: `claude mcp add --transport http FlashMemory ${url} --header "Authorization: Bearer ${t.token}"`,
        },
        {
          label:
            "Codex, Cursor and Grok Build (MCP tools + hooks for session memory and capture; run in a clone of github.com/meetdhanani17/xgmem)",
          code: `cd plugins/flashmemory && FLASHMEMORY_TOKEN=${t.token} node scripts/setup.mjs all --server ${publicApiUrl()}`,
        },
        {
          label: "Codex, MCP tools only (~/.codex/config.toml)",
          code: `[mcp_servers.flashmemory]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${t.token}" }`,
        },
        {
          label: "Cursor, MCP tools only (~/.cursor/mcp.json)",
          code: JSON.stringify(
            {
              mcpServers: {
                flashmemory: { url, headers: { Authorization: `Bearer ${t.token}` } },
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  });
}

// ---------- OAuth (ChatGPT, grok.com, Claude.ai) ----------

/** Approve or deny an app's sign-in request, then send the browser back to the app. */
export async function decideOAuth(f: FormData) {
  const id = s(f, "request");
  const decision = f.get("decision") === "approve" ? "approve" : "deny";
  const r = await api<{ redirect: string }>(`/v1/oauth/requests/${encodeURIComponent(id ?? "")}/${decision}`, { method: "POST" });
  redirect(r.redirect);
}

export async function revokeApp(_: State, f: FormData) {
  return act(async () => {
    await api(`/v1/oauth/apps/${encodeURIComponent(s(f, "id") ?? "")}`, { method: "DELETE" });
    return "Disconnected";
  });
}

export async function revokeToken(_: State, f: FormData) {
  return act(async () => {
    await api(`/v1/tokens/${s(f, "id")}`, { method: "DELETE" });
    return "Revoked";
  });
}

// ---------- projects ----------

export async function createProject(_: State, f: FormData) {
  return act(async () => {
    const p = await api("/v1/admin/projects", {
      method: "POST",
      body: { name: s(f, "name") },
    });
    redirect(`/workspaces/${p.id}`);
  });
}

const projectPath = (f: FormData) =>
  `/v1/admin/projects/${encodeURIComponent(s(f, "project") ?? "")}`;

export async function renameProject(_: State, f: FormData) {
  return act(async () => {
    await api(projectPath(f), {
      method: "PATCH",
      body: { name: s(f, "name") },
    });
    return "Renamed";
  });
}

export async function deleteProject(_: State, f: FormData) {
  return act(async () => {
    await api(projectPath(f), {
      method: "DELETE",
      body: { confirm: s(f, "confirm") ?? "" },
    });
    redirect("/workspaces");
  });
}

export async function setProjectMember(_: State, f: FormData) {
  return act(async () => {
    await api(`${projectPath(f)}/members`, {
      method: "PUT",
      body: { email: s(f, "email"), role: s(f, "role") },
    });
    return "Saved";
  });
}

export async function removeProjectMember(_: State, f: FormData) {
  return act(async () => {
    await api(
      `${projectPath(f)}/members/${encodeURIComponent(s(f, "email") ?? "")}`,
      { method: "DELETE" },
    );
    return "Removed";
  });
}

export async function addRepository(_: State, f: FormData) {
  return act(async () => {
    const r = await api(`${projectPath(f)}/repositories`, {
      method: "POST",
      body: { remote: s(f, "remote") },
    });
    return `Linked ${r.remote}`;
  });
}

export async function removeRepository(_: State, f: FormData) {
  return act(async () => {
    await api(`${projectPath(f)}/repositories/${s(f, "id")}`, {
      method: "DELETE",
    });
    return "Unlinked";
  });
}

// ---------- memories ----------

// ---------- documents ----------

const DOCUMENT_TYPES = /\.(pdf|docx|doc|txt|md|markdown)$/i;

/** Uploads a document; the server extracts its memories in the background. */
export async function uploadDocument(_: State, f: FormData) {
  return act(async () => {
    const file = f.get("file");
    if (!(file instanceof File) || file.size === 0) return { error: "Choose a file to upload" };
    if (!DOCUMENT_TYPES.test(file.name)) return { error: "Upload a PDF, Word (.docx or .doc), text (.txt) or Markdown (.md) file" };
    if (file.size > uploadMaxMb() * 1024 * 1024) return { error: `The file is larger than ${uploadMaxMb()} MB` };
    const target = s(f, "target") ?? "personal"; // "personal", "organization" or "workspace:<name>"
    const i = target.indexOf(":");
    const q = new URLSearchParams({ filename: file.name, scope: i < 0 ? target : target.slice(0, i) });
    if (i >= 0) q.set("workspace", target.slice(i + 1));
    const r = await apiUpload<{ chars: number; truncated: boolean }>(`/v1/documents?${q}`, file);
    return `Uploaded ${file.name}. Its memories are being extracted; this list updates as they are saved.${
      r.truncated ? " It is very long: only the first 240,000 characters are used." : ""
    }`;
  });
}

export async function forgetMemory(_: State, f: FormData) {
  return act(async () => {
    await api(`/v1/memories/${s(f, "id")}`, { method: "DELETE" });
    redirect("/memories");
  });
}

// ---------- inbox (memories extracted from agent sessions) ----------

export async function approveMemory(_: State, f: FormData) {
  return act(async () => {
    await api(`/v1/memories/${s(f, "id")}/approve`, { method: "POST", body: {} });
    return "Approved";
  });
}

export async function rejectMemory(_: State, f: FormData) {
  return act(async () => {
    await api(`/v1/memories/${s(f, "id")}`, { method: "DELETE" });
    return "Rejected";
  });
}

// ---------- duplicates ----------

export async function mergeDuplicates(_: State, f: FormData) {
  return act(async () => {
    const keep = s(f, "keep");
    if (!keep) return { error: "Choose the memory to keep" };
    const remove = f.getAll("id").filter((id) => id !== keep);
    const r = await api<{ merged: number }>("/v1/memories/duplicates/merge", { method: "POST", body: { keep, remove } });
    return `Merged ${r.merged + 1} memories into one`;
  });
}

export async function keepDuplicates(_: State, f: FormData) {
  return act(async () => {
    await api("/v1/memories/duplicates/dismiss", { method: "POST", body: { ids: f.getAll("id") } });
    return "Kept as separate memories";
  });
}

/** Undoes a merge or an automatic update: the older memory is current again, next to the newer one. */
export async function separateMemory(_: State, f: FormData) {
  return act(async () => {
    await api(`/v1/memories/${s(f, "id")}/separate`, { method: "POST" });
    return "Restored as its own memory";
  });
}

export async function setCapture(_: State, f: FormData) {
  return act(async () => {
    const capture = f.get("capture") === "on";
    await api(projectPath(f), { method: "PATCH", body: { capture } });
    return capture ? "Automatic capture is on" : "Automatic capture is off";
  });
}

// ---------- playground ----------

export type PlaygroundAnswer = {
  answer: string;
  provider: string;
  model: string;
  sources: { n: number; id: string; title: string; space: string; kind: string; relevance: number | null }[];
  facts: { entity: string; predicate: string; value: string; status: string; entityId: string; spaceId: string }[];
  timing: { searchMs: number; modelMs: number };
};
type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    if (e instanceof ApiError) return { ok: false, error: e.message };
    throw e;
  }
}

/** One question to the Playground. The API key is passed through to the FlashMemory server for this request only. */
export async function playgroundAsk(input: {
  provider: string;
  model?: string;
  apiKey?: string;
  scope: string;
  workspace?: string;
  messages: { role: "user" | "assistant"; content: string }[];
}) {
  return call(() => api<PlaygroundAnswer>("/v1/playground/chat", { method: "POST", body: input }));
}

export async function playgroundModels(provider: string, apiKey?: string) {
  return call(() => api<{ id: string; name: string }[]>("/v1/playground/models", { method: "POST", body: { provider, apiKey } }));
}
