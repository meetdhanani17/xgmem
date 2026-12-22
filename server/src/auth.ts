import "./env"; // old XGMEM_* setting names still work
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { BadRequestException, ForbiddenException, HttpException, NotFoundException, UnauthorizedException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { z } from "zod";
import { audit, type Ctx, pool, tx } from "./db";
import { createOrgWithOwner, email, hash, issueToken, name, requireAdmin } from "./admin";
import { sendMail, webLink } from "./mail";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const N = 16384, R = 8, P = 1;
const password = z.string().min(10, "Use at least 10 characters").max(200);

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N, r: R, p: P });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

// Verifying against this when the email is unknown keeps response time the same either way.
const DUMMY = hashPassword(randomBytes(16).toString("hex"));

async function verifyPassword(pw: string, stored: string | null) {
  const [, n, r, p, salt, key] = (stored ?? (await DUMMY)).split("$");
  const expected = Buffer.from(key, "base64");
  const got = await scrypt(pw, Buffer.from(salt, "base64"), expected.length, { N: +n, r: +r, p: +p });
  return stored !== null && timingSafeEqual(got, expected);
}

// ponytail: in-memory, per instance; move to Postgres or Redis when running several instances.
const failures = new Map<string, { n: number; until: number }>();
const LIMIT = 10, WINDOW_MS = 15 * 60_000;
function checkRate(key: string, limit = LIMIT) {
  const f = failures.get(key);
  if (f && f.until > Date.now() && f.n >= limit) throw new HttpException("Too many attempts. Try again in 15 minutes.", 429);
}
function recordFailure(key: string) {
  const f = failures.get(key);
  failures.set(key, f && f.until > Date.now() ? { n: f.n + 1, until: f.until } : { n: 1, until: Date.now() + WINDOW_MS });
}

/** Organizations of a user, oldest membership first. */
async function orgsOf(userId: string) {
  const { rows } = await pool.query(
    `SELECT o.id, o.name, om.role FROM organization_members om JOIN organizations o ON o.id = om.organization_id
      WHERE om.user_id = $1 ORDER BY om.created_at`,
    [userId]
  );
  return rows as { id: string; name: string; role: string }[];
}

async function newSession(orgId: string, userId: string, action: string) {
  return tx(async (c) => {
    const s = await issueToken(c, orgId, userId, "web", "session");
    await c.query("INSERT INTO audit_logs (organization_id, user_id, action, target_id) VALUES ($1, $2, $3, $4)", [orgId, userId, action, s.id]);
    return { session: s.token, expiresAt: s.expiresAt };
  });
}

export const LoginInput = z.object({ email, password: z.string().max(200), organizationId: z.uuid().optional() });

export async function login(input: unknown) {
  const a = LoginInput.parse(input);
  checkRate(a.email);
  const { rows } = await pool.query("SELECT id, password_hash FROM users WHERE email = $1", [a.email]);
  const ok = await verifyPassword(a.password, rows[0]?.password_hash ?? null);
  const orgs = ok ? await orgsOf(rows[0].id) : [];
  if (!ok || !orgs.length) {
    recordFailure(a.email);
    throw new UnauthorizedException("Wrong email or password");
  }
  failures.delete(a.email);
  const org = orgs.find((o) => o.id === a.organizationId) ?? orgs[0];
  return { ...(await newSession(org.id, rows[0].id, "auth.login")), organizationId: org.id };
}

async function findInvite(token: string) {
  const { rows } = await pool.query(
    `SELECT t.id, t.user_id, t.organization_id, u.email, u.name, o.name AS organization, u.password_hash IS NOT NULL AS active
       FROM api_tokens t JOIN users u ON u.id = t.user_id JOIN organizations o ON o.id = t.organization_id
       JOIN organization_members om ON om.organization_id = t.organization_id AND om.user_id = t.user_id
      WHERE t.token_hash = $1 AND t.kind = 'invite' AND t.revoked_at IS NULL AND t.expires_at > now()`,
    [hash(token)]
  );
  if (!rows[0]) throw new NotFoundException("This link is invalid, used or expired. Request a new one with Forgot password on the sign-in page, or ask an admin.");
  return rows[0];
}

export async function inviteInfo(token: string) {
  const i = await findInvite(token);
  return { email: i.email, name: i.name, organization: i.organization, active: i.active as boolean };
}

/** Sets the password from a one-time invite and signs in. Also how an admin-issued reset works:
 * every other session of the user ends. */
export async function acceptInvite(input: unknown) {
  const a = z.object({ token: z.string().max(200), password, name: name.optional() }).parse(input);
  const i = await findInvite(a.token);
  const pwHash = await hashPassword(a.password);
  await tx(async (c) => {
    const used = await c.query("UPDATE api_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id", [i.id]);
    if (!used.rows[0]) throw new NotFoundException("This invite link was already used");
    await c.query("UPDATE users SET password_hash = $2, name = COALESCE($3, name) WHERE id = $1", [i.user_id, pwHash, a.name ?? null]);
    await c.query("UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND kind = 'session' AND revoked_at IS NULL", [i.user_id]);
  });
  return { ...(await newSession(i.organization_id, i.user_id, "auth.invite.accept")), organizationId: i.organization_id };
}

export const signupOpen = () => process.env.FLASHMEMORY_ALLOW_SIGNUP !== "false";
export const options = () => ({ signup: signupOpen() });

/** Ends the user's open invites and issues a fresh one: an emailed one-time link to the page where a
 * password is set. Sign-up, forgot password and admin invites all end there. */
async function freshInvite(c: PoolClient, orgId: string, userId: string, action: string) {
  await c.query("UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND kind = 'invite' AND revoked_at IS NULL", [userId]);
  const t = await issueToken(c, orgId, userId, "invite", "invite");
  await c.query("INSERT INTO audit_logs (organization_id, user_id, action, target_id) VALUES ($1, $2, $3, $2)", [orgId, userId, action]);
  return webLink(`/invite/${t.token}`);
}

const userQuery = `SELECT u.id, u.password_hash IS NOT NULL AS active,
       (SELECT organization_id FROM organization_members WHERE user_id = u.id ORDER BY created_at LIMIT 1) AS org
  FROM users u WHERE u.email = $1`;

/** Sign-up and forgot password share one limit per address, so neither can flood someone's inbox. */
function mailRate(mail: string) {
  checkRate(`mail:${mail}`, 3);
  recordFailure(`mail:${mail}`);
}

const resetMail = (link: string) =>
  `Use this link to set a new password for your FlashMemory account (valid for 7 days, once):\n${link}\n\n` +
  `Then sign in at ${webLink("/login")}\n\nIf you didn't ask for this, ignore this email. Nothing changes until the link is opened.`;

/** Self-service sign-up. Nothing is usable until the emailed link is opened: it is a one-time
 * invite into the person's own new workspace, where they choose their password, so a password only
 * ever exists for a confirmed address. The answer is the same whether or not the email already has
 * an account; an existing account gets a password-reset email instead. */
export async function signup(input: unknown) {
  if (!signupOpen()) throw new ForbiddenException("Sign-up is turned off on this server. Ask an organization admin for an invite.");
  const a = z.object({ email, name: name.optional(), workspace: name.optional() }).parse(input);
  mailRate(a.email);
  const r = await tx(async (c) => {
    const { rows } = await c.query(userQuery, [a.email]);
    let { id: userId, org: orgId, active = false } = rows[0] ?? {};
    // ponytail: an unconfirmed sign-up keeps its user and empty workspace; add a cleanup job if they pile up.
    if (!orgId) ({ orgId, userId } = await createOrgWithOwner(c, a.workspace ?? `${a.name ?? a.email.split("@")[0]}'s workspace`, a.email, a.name));
    return { link: await freshInvite(c, orgId, userId, active ? "auth.reset.request" : "auth.signup"), active };
  });
  if (r.active) await sendMail(a.email, "Reset your FlashMemory password", `You already have an FlashMemory account with this email.\n\n${resetMail(r.link)}`);
  else
    await sendMail(
      a.email,
      "Welcome to flashmemory: confirm your email",
      `Welcome to flashmemory.\n\nOpen this link to confirm your email and choose a password (valid for 7 days, once):\n${r.link}\n\nIf you didn't sign up, ignore this email. The account stays unusable.`
    );
  return { ok: true };
}

/** Forgot password: emails a one-time link to set a new password. Works with sign-up off too. Same
 * answer and timing whether or not the account exists (the email is sent in the background). Also
 * resends a lost invite to someone who never set a password. */
export async function forgotPassword(input: unknown) {
  const a = z.object({ email }).parse(input);
  mailRate(a.email);
  const link = await tx(async (c) => {
    const { rows } = await c.query(userQuery, [a.email]);
    return rows[0]?.org ? freshInvite(c, rows[0].org, rows[0].id, "auth.reset.request") : null;
  });
  if (link) sendMail(a.email, "Reset your FlashMemory password", resetMail(link)).catch((e) => console.error("[mail] reset email failed:", e.message));
  return { ok: true };
}

export async function logout(ctx: Ctx) {
  if (ctx.kind === "session") await pool.query("UPDATE api_tokens SET revoked_at = now() WHERE id = $1", [ctx.tokenId]);
  return { ok: true };
}

export async function changePassword(ctx: Ctx, input: unknown) {
  const a = z.object({ current: z.string().max(200), next: password }).parse(input);
  const { rows } = await pool.query("SELECT password_hash FROM users WHERE id = $1", [ctx.userId]);
  if (!(await verifyPassword(a.current, rows[0]?.password_hash ?? null))) throw new BadRequestException("Current password is wrong");
  const pwHash = await hashPassword(a.next);
  await tx(async (c) => {
    await c.query("UPDATE users SET password_hash = $2 WHERE id = $1", [ctx.userId, pwHash]);
    // Sign out everywhere else; the current session stays.
    await c.query("UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND kind = 'session' AND revoked_at IS NULL AND id <> $2", [
      ctx.userId,
      ctx.tokenId,
    ]);
    await audit(c, ctx, "auth.password.change", ctx.userId);
  });
  return { ok: true };
}

// ---------- organizations ----------

export const listOrgs = (ctx: Ctx) => orgsOf(ctx.userId);

/** Signs in to another organization the user belongs to; the current session ends. */
export async function switchOrg(ctx: Ctx, input: unknown) {
  const a = z.object({ organizationId: z.uuid() }).parse(input);
  if (!(await orgsOf(ctx.userId)).some((o) => o.id === a.organizationId)) throw new NotFoundException("Not a member of that organization");
  const s = await newSession(a.organizationId, ctx.userId, "auth.switch");
  await logout(ctx);
  return { ...s, organizationId: a.organizationId };
}

/** Any signed-in user can create an organization; they become its owner. */
export async function createOrg(ctx: Ctx, input: unknown) {
  const a = z.object({ name }).parse(input);
  const { rows } = await pool.query("SELECT email FROM users WHERE id = $1", [ctx.userId]);
  return tx(async (c) => {
    const { orgId } = await createOrgWithOwner(c, a.name, rows[0].email);
    await audit(c, { ...ctx, orgId }, "org.create", orgId);
    return { id: orgId, name: a.name };
  });
}

export async function renameOrg(ctx: Ctx, input: unknown) {
  requireAdmin(ctx);
  const a = z.object({ name }).parse(input);
  await tx(async (c) => {
    await c.query("UPDATE organizations SET name = $2 WHERE id = $1", [ctx.orgId, a.name]);
    await audit(c, ctx, "org.rename", ctx.orgId, { name: a.name });
  });
  return { id: ctx.orgId, name: a.name };
}

/** Deletes the organization with every project, member link, credential and memory in it.
 * Owners only, and the caller must repeat the organization's name. */
export async function deleteOrg(ctx: Ctx, input: unknown) {
  if (ctx.role !== "owner") throw new ForbiddenException("Only an owner can delete the organization");
  const a = z.object({ confirm: z.string() }).parse(input ?? {});
  return tx(async (c) => {
    const { rows } = await c.query("SELECT name FROM organizations WHERE id = $1", [ctx.orgId]);
    if (a.confirm !== rows[0].name) throw new BadRequestException("Type the organization name to confirm");
    await audit(c, ctx, "org.delete", ctx.orgId, { name: rows[0].name }); // audit rows have no FK, so this one survives
    await c.query("DELETE FROM organizations WHERE id = $1", [ctx.orgId]);
    return { deleted: rows[0].name };
  });
}
