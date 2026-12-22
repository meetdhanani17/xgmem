import "./env"; // old XGMEM_* setting names still work
// OAuth 2.1 authorization server for MCP clients (MCP authorization spec): ChatGPT, grok.com,
// Claude.ai and others that can't take a pasted API token.
//   discovery   GET  /.well-known/oauth-protected-resource[/mcp], /.well-known/oauth-authorization-server
//   register    POST /oauth/register         dynamic client registration (RFC 7591)
//   authorize   GET  /oauth/authorize        checks the request, sends the browser to the dashboard's consent page
//   consent     GET/POST /v1/oauth/requests/:id[/approve|/deny]   (dashboard session)
//   token       POST /oauth/token            authorization_code (+ PKCE S256) and refresh_token grants
// The user signs in and approves on the dashboard; this server never sees their password here.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NotFoundException } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { hash } from "./admin";
import { audit, type Ctx, pool, tx } from "./db";
import { webLink } from "./mail";

const ACCESS_TTL_S = 3600; // access tokens: 1 hour
const REFRESH_TTL_DAYS = 30; // refresh tokens rotate on every use
const REQUEST_TTL_MIN = 10; // from /authorize to the code being redeemed
export const SCOPE = "memory";

/** FLASHMEMORY_PUBLIC_URL as an origin. A value without a scheme ("api.example.com") gets https://, since
 *  MCP clients reject discovery metadata whose resource / issuer isn't an absolute URL. */
const PUBLIC_URL = (() => {
  const raw = process.env.FLASHMEMORY_PUBLIC_URL?.trim();
  if (!raw) return null;
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  const web = process.env.FLASHMEMORY_WEB_URL ? new URL(process.env.FLASHMEMORY_WEB_URL).host : null;
  if (url.host === web)
    console.warn(`FLASHMEMORY_PUBLIC_URL (${url.host}) is the dashboard's address; it must be this API's public address`);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
})();

/** This API's public origin, e.g. https://api.xgmem.meetdhanani.com. Set FLASHMEMORY_PUBLIC_URL behind a proxy. */
export function issuer(req: Request) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = (req.header("x-forwarded-proto") ?? req.protocol).split(",")[0].trim();
  return `${proto}://${req.header("x-forwarded-host") ?? req.header("host")}`;
}

/** Errors the token and registration endpoints return as RFC 6749 JSON ({error, error_description}). */
export class OAuthError extends Error {
  constructor(public error: string, public description: string, public status = 400) {
    super(description);
  }
}

// ---------- discovery ----------

export const protectedResource = (req: Request) => ({
  resource: `${issuer(req)}/mcp`,
  authorization_servers: [issuer(req)],
  bearer_methods_supported: ["header"],
  scopes_supported: [SCOPE],
  resource_name: "FlashMemory memory",
});

export const authorizationServer = (req: Request) => {
  const iss = issuer(req);
  return {
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/oauth/token`,
    registration_endpoint: `${iss}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
  };
};

// ---------- registration ----------

/** https anywhere, or http on a loopback address (desktop apps and local testing). No fragments. */
const redirectUri = z.string().max(2000).refine((u) => {
  try {
    const x = new URL(u);
    if (x.hash) return false;
    if (x.protocol === "https:") return true;
    return x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname);
  } catch {
    return false;
  }
}, "redirect_uris must be https, or http on localhost");

export async function register(body: unknown) {
  const r = z
    .object({
      redirect_uris: z.array(redirectUri).min(1).max(10),
      client_name: z.string().trim().min(1).max(100).optional(),
      token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).default("none"),
      grant_types: z.array(z.string()).optional(),
      response_types: z.array(z.string()).optional(),
    })
    .safeParse(body);
  if (!r.success) throw new OAuthError("invalid_client_metadata", r.error.issues.map((i) => i.message).join("; "));
  const a = r.data;
  // ponytail: registrations are open (the spec expects that) and never expire; prune unused ones if this table grows.
  const clientId = `fmc_${randomBytes(16).toString("base64url")}`;
  const secret = a.token_endpoint_auth_method === "none" ? null : `xgcs_${randomBytes(32).toString("base64url")}`;
  const name = a.client_name ?? new URL(a.redirect_uris[0]).hostname;
  await pool.query("INSERT INTO oauth_clients (id, secret_hash, name, redirect_uris) VALUES ($1, $2, $3, $4)", [clientId, secret && hash(secret), name, a.redirect_uris]);
  return {
    client_id: clientId,
    ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: name,
    redirect_uris: a.redirect_uris,
    token_endpoint_auth_method: a.token_endpoint_auth_method,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

// ---------- authorize ----------

/** Where to send the browser after /oauth/authorize: the consent page, or back to the client with an
 * error. Returns {error} instead when the client or redirect_uri can't be trusted (never redirect there). */
export async function authorize(req: Request, q: Record<string, string | undefined>): Promise<{ redirect: string } | { error: string }> {
  const client = q.client_id
    ? (await pool.query("SELECT id, name, redirect_uris FROM oauth_clients WHERE id = $1", [q.client_id])).rows[0]
    : undefined;
  if (!client) return { error: "Unknown client_id. The app must register first." };
  if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return { error: "redirect_uri is not registered for this app." };
  const back = (error: string, description: string) => {
    const u = new URL(q.redirect_uri!);
    u.searchParams.set("error", error);
    u.searchParams.set("error_description", description);
    if (q.state) u.searchParams.set("state", q.state);
    return { redirect: u.toString() };
  };
  if (q.response_type !== "code") return back("unsupported_response_type", "Only response_type=code is supported");
  if (!q.code_challenge || q.code_challenge_method !== "S256" || !/^[\w-]{43,128}$/.test(q.code_challenge))
    return back("invalid_request", "PKCE with code_challenge_method=S256 is required");
  if (q.resource && q.resource.replace(/\/+$/, "") !== `${issuer(req)}/mcp`) return back("invalid_target", "Unknown resource");
  const { rows } = await pool.query(
    `INSERT INTO oauth_requests (client_id, redirect_uri, state, code_challenge, scope, resource, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7)) RETURNING id`,
    [client.id, q.redirect_uri, q.state ?? null, q.code_challenge, q.scope ?? SCOPE, q.resource ?? null, REQUEST_TTL_MIN]
  );
  return { redirect: webLink(`/oauth/consent?request=${rows[0].id}`) };
}

// ---------- consent (dashboard session) ----------

async function pending(id: string) {
  if (!z.uuid().safeParse(id).success) throw new NotFoundException("This sign-in request is invalid or expired. Start again from the app.");
  const { rows } = await pool.query(
    `SELECT r.*, c.name AS client_name FROM oauth_requests r JOIN oauth_clients c ON c.id = r.client_id
      WHERE r.id = $1 AND r.code_hash IS NULL AND r.expires_at > now()`,
    [id]
  );
  if (!rows[0]) throw new NotFoundException("This sign-in request is invalid or expired. Start again from the app.");
  return rows[0];
}

/** What the consent page shows. Only for a dashboard session, not for API or OAuth tokens. */
export async function describe(ctx: Ctx, id: string) {
  requireSession(ctx);
  const r = await pending(id);
  return { client: r.client_name, redirectHost: new URL(r.redirect_uri).host, scope: r.scope };
}

export async function decide(ctx: Ctx, id: string, approve: boolean) {
  requireSession(ctx);
  const r = await pending(id);
  const u = new URL(r.redirect_uri);
  if (r.state) u.searchParams.set("state", r.state);
  if (!approve) {
    await pool.query("DELETE FROM oauth_requests WHERE id = $1", [id]);
    u.searchParams.set("error", "access_denied");
    return { redirect: u.toString() };
  }
  const code = `fma_${randomBytes(32).toString("base64url")}`;
  await tx(async (c) => {
    const upd = await c.query(
      `UPDATE oauth_requests SET code_hash = $2, organization_id = $3, user_id = $4, expires_at = now() + make_interval(mins => $5)
        WHERE id = $1 AND code_hash IS NULL RETURNING id`,
      [id, hash(code), ctx.orgId, ctx.userId, REQUEST_TTL_MIN]
    );
    if (!upd.rows[0]) throw new NotFoundException("This sign-in request was already answered");
    await audit(c, ctx, "oauth.approve", null, { client: r.client_id });
  });
  u.searchParams.set("code", code);
  return { redirect: u.toString() };
}

function requireSession(ctx: Ctx) {
  // A pasted API token or an OAuth token must not be able to approve new access by itself.
  if (ctx.kind !== "session") throw new NotFoundException("Sign in on the dashboard to approve apps");
}

// ---------- token ----------

const safeEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** client_id (+ secret for confidential clients) from the body or HTTP Basic. */
async function client(req: Request, body: Record<string, string | undefined>) {
  let id = body.client_id;
  let secret = body.client_secret;
  const basic = /^Basic (.+)$/i.exec(req.header("authorization") ?? "")?.[1];
  if (basic) {
    const [u, p] = Buffer.from(basic, "base64").toString().split(":");
    id = decodeURIComponent(u ?? "");
    secret = decodeURIComponent(p ?? "");
  }
  const c = id ? (await pool.query("SELECT id, secret_hash FROM oauth_clients WHERE id = $1", [id])).rows[0] : undefined;
  if (!c) throw new OAuthError("invalid_client", "Unknown client", 401);
  if (c.secret_hash && !(secret && safeEq(hash(secret), c.secret_hash))) throw new OAuthError("invalid_client", "Bad client credentials", 401);
  return c.id as string;
}

async function issuePair(c: import("pg").PoolClient, orgId: string, userId: string, clientId: string) {
  const access = `fmo_${randomBytes(32).toString("base64url")}`;
  const refresh = `fmr_${randomBytes(32).toString("base64url")}`;
  await c.query(
    `INSERT INTO api_tokens (organization_id, user_id, token_hash, name, kind, client_id, expires_at) VALUES
       ($1, $2, $3, 'oauth', 'oauth', $5, now() + make_interval(secs => $6)),
       ($1, $2, $4, 'oauth', 'oauth_refresh', $5, now() + make_interval(days => $7))`,
    [orgId, userId, hash(access), hash(refresh), clientId, ACCESS_TTL_S, REFRESH_TTL_DAYS]
  );
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
}

export async function token(req: Request, body: Record<string, string | undefined>) {
  const clientId = await client(req, body);
  if (body.grant_type === "authorization_code") {
    if (!body.code || !body.code_verifier) throw new OAuthError("invalid_request", "code and code_verifier are required");
    return tx(async (c) => {
      // Single use: the row is claimed in the same statement that checks it.
      const { rows } = await c.query(
        `UPDATE oauth_requests SET used_at = now()
          WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING *`,
        [hash(body.code!)]
      );
      const r = rows[0];
      if (!r || r.client_id !== clientId) throw new OAuthError("invalid_grant", "Invalid, expired or used code");
      if (body.redirect_uri && body.redirect_uri !== r.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri does not match");
      const challenge = createHash("sha256").update(body.code_verifier!).digest("base64url");
      if (!safeEq(challenge, r.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed");
      const pair = await issuePair(c, r.organization_id, r.user_id, clientId);
      await c.query("INSERT INTO audit_logs (organization_id, user_id, action, detail) VALUES ($1, $2, 'oauth.token', $3)", [r.organization_id, r.user_id, JSON.stringify({ client: clientId })]);
      return pair;
    });
  }
  if (body.grant_type === "refresh_token") {
    if (!body.refresh_token) throw new OAuthError("invalid_request", "refresh_token is required");
    return tx(async (c) => {
      const { rows } = await c.query(
        `UPDATE api_tokens t SET revoked_at = now()
           FROM organization_members om
          WHERE t.token_hash = $1 AND t.kind = 'oauth_refresh' AND t.revoked_at IS NULL AND t.expires_at > now()
            AND om.organization_id = t.organization_id AND om.user_id = t.user_id
          RETURNING t.organization_id, t.user_id, t.client_id`,
        [hash(body.refresh_token!)]
      );
      const t = rows[0];
      if (!t || t.client_id !== clientId) throw new OAuthError("invalid_grant", "Invalid or expired refresh token");
      return issuePair(c, t.organization_id, t.user_id, clientId);
    });
  }
  throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

// ---------- connected apps (dashboard) ----------

export async function grants(ctx: Ctx) {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, min(t.created_at) AS connected_at, max(t.last_used_at) AS last_used_at
       FROM api_tokens t JOIN oauth_clients c ON c.id = t.client_id
      WHERE t.organization_id = $1 AND t.user_id = $2 AND t.revoked_at IS NULL AND t.expires_at > now()
      GROUP BY c.id, c.name ORDER BY connected_at`,
    [ctx.orgId, ctx.userId]
  );
  return rows;
}

export async function revokeGrant(ctx: Ctx, clientId: string) {
  return tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE api_tokens SET revoked_at = now()
        WHERE client_id = $1 AND organization_id = $2 AND user_id = $3 AND revoked_at IS NULL RETURNING id`,
      [clientId, ctx.orgId, ctx.userId]
    );
    if (!rows.length) throw new NotFoundException("No such connected app");
    await audit(c, ctx, "oauth.revoke", null, { client: clientId });
    return { revoked: clientId };
  });
}
