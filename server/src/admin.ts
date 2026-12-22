import { createHash, randomBytes } from "node:crypto";
import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import type { PoolClient } from "pg";
import { z } from "zod";
import { audit, type Ctx, pool, tx } from "./db";
import { normalizeRemote } from "./memories";

export const hash = (token: string) => createHash("sha256").update(token).digest("hex");
export const email = z.email().transform((e) => e.toLowerCase());
export const name = z.string().trim().min(1).max(200);
const uuid = z.uuid();

export type TokenKind = "api" | "session" | "invite";
const TTL_DAYS: Record<TokenKind, number | null> = { api: null, session: 7, invite: 7 };

/** High-entropy random credential: SHA-256 is enough to store it (no slow hash needed). Shown once. */
export async function issueToken(c: PoolClient, orgId: string, userId: string, tokenName: string, kind: TokenKind = "api") {
  // The prefix is only a label (tokens are checked by hash): tokens issued with the old xg… prefixes keep working.
  const token = `${kind === "api" ? "fmm" : kind === "session" ? "fms" : "fmi"}_${randomBytes(32).toString("base64url")}`;
  const { rows } = await c.query(
    `INSERT INTO api_tokens (organization_id, user_id, token_hash, name, kind, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) RETURNING id, expires_at`,
    [orgId, userId, hash(token), tokenName, kind, TTL_DAYS[kind]]
  );
  return { id: rows[0].id as string, token, expiresAt: rows[0].expires_at as Date | null };
}

/** Resolves an `api`, `session` or `oauth` (access) credential. Invites and refresh tokens never
 * authenticate API calls; AuthGuard limits `oauth` to /mcp. */
export async function authenticate(token: string): Promise<Ctx | null> {
  const { rows } = await pool.query(
    `SELECT t.id, t.kind, t.user_id, t.organization_id, om.role, t.last_used_at > now() - interval '5 minutes' AS fresh
       FROM api_tokens t
       JOIN organization_members om ON om.organization_id = t.organization_id AND om.user_id = t.user_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.kind IN ('api', 'session', 'oauth')
        AND (t.expires_at IS NULL OR t.expires_at > now())`,
    [hash(token)]
  );
  const t = rows[0];
  if (!t) return null;
  if (!t.fresh) pool.query("UPDATE api_tokens SET last_used_at = now() WHERE id = $1", [t.id]).catch(() => {});
  return { userId: t.user_id, orgId: t.organization_id, role: t.role, tokenId: t.id, kind: t.kind };
}

export async function upsertMember(c: PoolClient, orgId: string, mail: string, displayName: string | undefined, role: string) {
  const u = await c.query(
    "INSERT INTO users (email, name) VALUES ($1, $2) ON CONFLICT (email) DO UPDATE SET name = COALESCE(users.name, EXCLUDED.name) RETURNING id, password_hash IS NOT NULL AS active",
    [mail, displayName ?? null]
  );
  const userId: string = u.rows[0].id;
  await c.query(
    `INSERT INTO organization_members (organization_id, user_id, role) VALUES ($1, $2, $3)
     ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [orgId, userId, role]
  );
  await c.query("INSERT INTO memory_spaces (organization_id, kind, owner_user_id) VALUES ($1, 'personal', $2) ON CONFLICT DO NOTHING", [
    orgId,
    userId,
  ]);
  return { userId, active: u.rows[0].active as boolean };
}

/** A new organization with its org space and an owner. Used by bootstrap and POST /v1/orgs. */
export async function createOrgWithOwner(c: PoolClient, orgName: string, ownerEmail: string, ownerName?: string) {
  const org = await c.query("INSERT INTO organizations (name) VALUES ($1) RETURNING id", [name.parse(orgName)]);
  const orgId: string = org.rows[0].id;
  await c.query("INSERT INTO memory_spaces (organization_id, kind) VALUES ($1, 'organization')", [orgId]);
  const { userId, active } = await upsertMember(c, orgId, email.parse(ownerEmail), ownerName, "owner");
  return { orgId, userId, active };
}

/** First organization and its owner: an invite link to set the password, and an API token. */
export async function bootstrap(orgName: string, ownerEmail: string, ownerName?: string) {
  return tx(async (c) => {
    const { orgId, userId } = await createOrgWithOwner(c, orgName, ownerEmail, ownerName);
    const t = await issueToken(c, orgId, userId, "bootstrap");
    const invite = await issueToken(c, orgId, userId, "bootstrap", "invite");
    await audit(c, { orgId, userId, role: "owner" }, "org.bootstrap", orgId);
    return { orgId, userId, token: t.token, invite: invite.token };
  });
}

export const requireAdmin = (ctx: Ctx) => {
  if (ctx.role === "member") throw new ForbiddenException("Organization owner or admin required");
};

export async function me(ctx: Ctx) {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.name, o.id AS organization_id, o.name AS organization
       FROM users u, organizations o WHERE u.id = $1 AND o.id = $2`,
    [ctx.userId, ctx.orgId]
  );
  return { ...rows[0], role: ctx.role };
}

// ---------- organization members ----------

export const UserInput = z.object({ email, name: name.optional(), role: z.enum(["owner", "admin", "member"]).default("member") });

/** Adds a member or changes their role. A user who has never set a password gets an invite link. */
export async function addUser(ctx: Ctx, input: unknown) {
  requireAdmin(ctx);
  const a = UserInput.parse(input);
  return tx(async (c) => {
    const cur = await c.query(
      "SELECT om.role FROM organization_members om JOIN users u ON u.id = om.user_id WHERE om.organization_id = $1 AND u.email = $2",
      [ctx.orgId, a.email]
    );
    if ((a.role === "owner" || cur.rows[0]?.role === "owner") && ctx.role !== "owner")
      throw new ForbiddenException("Only an owner can grant or change the owner role");
    if (cur.rows[0]?.role === "owner" && a.role !== "owner") await assertAnotherOwner(c, ctx.orgId, a.email);
    const { userId, active } = await upsertMember(c, ctx.orgId, a.email, a.name, a.role);
    const invite = !cur.rows[0] && !active ? (await issueToken(c, ctx.orgId, userId, "invite", "invite")).token : undefined;
    await audit(c, ctx, "org.member.set", userId, { role: a.role });
    return { userId, email: a.email, role: a.role, invite };
  });
}

async function assertAnotherOwner(c: PoolClient, orgId: string, exceptEmail: string) {
  const { rows } = await c.query(
    "SELECT count(*)::int AS n FROM organization_members om JOIN users u ON u.id = om.user_id WHERE om.organization_id = $1 AND om.role = 'owner' AND u.email <> $2",
    [orgId, exceptEmail]
  );
  if (!rows[0].n) throw new BadRequestException("An organization needs at least one owner");
}

export async function listMembers(ctx: Ctx) {
  requireAdmin(ctx);
  const { rows } = await pool.query(
    `SELECT u.email, u.name, om.role, u.password_hash IS NOT NULL AS active, om.created_at AS joined_at
       FROM organization_members om JOIN users u ON u.id = om.user_id
      WHERE om.organization_id = $1 ORDER BY om.created_at`,
    [ctx.orgId]
  );
  return rows;
}

/** New one-time link to set a password: for members who lost theirs, or never used their invite.
 * Earlier unused invites stop working. */
export async function reinvite(ctx: Ctx, userEmail: string) {
  requireAdmin(ctx);
  return tx(async (c) => {
    const { rows } = await c.query(
      "SELECT u.id, om.role FROM organization_members om JOIN users u ON u.id = om.user_id WHERE om.organization_id = $1 AND u.email = $2",
      [ctx.orgId, email.parse(userEmail)]
    );
    if (!rows[0]) throw new NotFoundException("No such member");
    if (rows[0].role === "owner" && ctx.role !== "owner") throw new ForbiddenException("Only an owner can reset an owner");
    await c.query("UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND kind = 'invite' AND revoked_at IS NULL", [rows[0].id]);
    const invite = await issueToken(c, ctx.orgId, rows[0].id, "invite", "invite");
    await audit(c, ctx, "org.member.invite", rows[0].id);
    return { email: userEmail, invite: invite.token, expiresAt: invite.expiresAt };
  });
}

/** Removing a member cascades to their project memberships and credentials. Their personal
 * memories stay in the database but are unreachable until they are added back. */
export async function removeUser(ctx: Ctx, userEmail: string) {
  requireAdmin(ctx);
  return tx(async (c) => {
    const { rows } = await c.query(
      `DELETE FROM organization_members om USING users u
        WHERE u.id = om.user_id AND om.organization_id = $1 AND u.email = $2
          AND om.role <> 'owner' RETURNING om.user_id`, // owners are demoted first, then removed
      [ctx.orgId, email.parse(userEmail)]
    );
    if (!rows[0]) throw new NotFoundException("No such member (demote an owner before removing them)");
    await audit(c, ctx, "org.member.remove", rows[0].user_id);
    return { removed: userEmail };
  });
}

// ---------- API tokens (for agents) ----------

export const TokenInput = z.object({ email: email.optional(), name: name.default("default") });

export async function createToken(ctx: Ctx, input: unknown) {
  const a = TokenInput.parse(input);
  return tx(async (c) => {
    let userId = ctx.userId;
    if (a.email) {
      const u = await c.query(
        "SELECT u.id FROM users u JOIN organization_members om ON om.user_id = u.id AND om.organization_id = $1 WHERE u.email = $2",
        [ctx.orgId, a.email]
      );
      if (!u.rows[0]) throw new NotFoundException("No such member");
      userId = u.rows[0].id;
    }
    if (userId !== ctx.userId) requireAdmin(ctx);
    const t = await issueToken(c, ctx.orgId, userId, a.name);
    await audit(c, ctx, "token.create", t.id, { for: userId });
    return { id: t.id, token: t.token };
  });
}

export async function listTokens(ctx: Ctx) {
  const { rows } = await pool.query(
    `SELECT id, name, created_at, last_used_at FROM api_tokens
      WHERE organization_id = $1 AND user_id = $2 AND kind = 'api' AND revoked_at IS NULL ORDER BY created_at`,
    [ctx.orgId, ctx.userId]
  );
  return rows;
}

export async function revokeToken(ctx: Ctx, tokenId: string) {
  if (!uuid.safeParse(tokenId).success) throw new NotFoundException("No such token");
  return tx(async (c) => {
    const { rows } = await c.query(
      `UPDATE api_tokens SET revoked_at = now()
        WHERE id = $1 AND organization_id = $2 AND kind = 'api' AND revoked_at IS NULL AND (user_id = $3 OR $4) RETURNING id`,
      [tokenId, ctx.orgId, ctx.userId, ctx.role !== "member"]
    );
    if (!rows[0]) throw new NotFoundException("No such token");
    await audit(c, ctx, "token.revoke", tokenId);
    return { revoked: tokenId };
  });
}

// ---------- projects ----------

const PROJECT = "(p.name = $2 OR p.id::text = $2)";

/** Org admins, or admins of that project, manage it. Returns the project id. */
async function manageProject(c: PoolClient, ctx: Ctx, project: string) {
  const { rows } = await c.query(
    `SELECT p.id, pm.role FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $3
      WHERE p.organization_id = $1 AND ${PROJECT}`,
    [ctx.orgId, project, ctx.userId]
  );
  const p = rows[0];
  if (!p || (ctx.role === "member" && !p.role)) throw new NotFoundException("Workspace not found or not accessible");
  if (ctx.role === "member" && p.role !== "admin") throw new ForbiddenException("Workspace admin required");
  return p.id as string;
}

/** Org admins see every project; members see the projects they belong to. */
export async function listProjects(ctx: Ctx) {
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.created_at, p.capture_enabled, pm.role AS my_role,
            (SELECT count(*)::int FROM project_members x WHERE x.project_id = p.id) AS members,
            (SELECT count(*)::int FROM repositories r WHERE r.project_id = p.id) AS repositories
       FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $2
      WHERE p.organization_id = $1 AND (pm.user_id IS NOT NULL OR $3)
      ORDER BY p.name`,
    [ctx.orgId, ctx.userId, ctx.role !== "member"]
  );
  return rows;
}

export async function getProject(ctx: Ctx, project: string) {
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.created_at, p.capture_enabled, pm.role AS my_role FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $3
      WHERE p.organization_id = $1 AND ${PROJECT} AND (pm.user_id IS NOT NULL OR $4)`,
    [ctx.orgId, project, ctx.userId, ctx.role !== "member"]
  );
  if (!rows[0]) throw new NotFoundException("Workspace not found or not accessible");
  const p = rows[0];
  const [members, repos] = await Promise.all([
    pool.query(
      "SELECT u.email, u.name, pm.role FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = $1 ORDER BY u.email",
      [p.id]
    ),
    pool.query("SELECT id, remote FROM repositories WHERE project_id = $1 ORDER BY remote", [p.id]),
  ]);
  return { ...p, can_manage: ctx.role !== "member" || p.my_role === "admin", members: members.rows, repositories: repos.rows };
}

export async function createProject(ctx: Ctx, input: unknown) {
  requireAdmin(ctx);
  const a = z.object({ name }).parse(input);
  return tx(async (c) => {
    const p = await c.query("INSERT INTO projects (organization_id, name) VALUES ($1, $2) RETURNING id", [ctx.orgId, a.name]);
    const projectId: string = p.rows[0].id;
    await c.query("INSERT INTO memory_spaces (organization_id, kind, project_id) VALUES ($1, 'project', $2)", [ctx.orgId, projectId]);
    // Org admins have no implicit project access; the creator starts as the project's admin.
    await c.query("INSERT INTO project_members (organization_id, project_id, user_id, role) VALUES ($1, $2, $3, 'admin')", [
      ctx.orgId,
      projectId,
      ctx.userId,
    ]);
    await audit(c, ctx, "project.create", projectId);
    return { id: projectId, name: a.name };
  });
}

/** Rename, and/or turn automatic capture on or off for the project. */
export async function updateProject(ctx: Ctx, project: string, input: unknown) {
  const a = z
    .object({ name: name.optional(), capture: z.boolean().optional() })
    .refine((x) => x.name !== undefined || x.capture !== undefined, "Give name or capture")
    .parse(input);
  return tx(async (c) => {
    const projectId = await manageProject(c, ctx, project);
    const { rows } = await c.query(
      "UPDATE projects SET name = COALESCE($2, name), capture_enabled = COALESCE($3, capture_enabled) WHERE id = $1 RETURNING name, capture_enabled",
      [projectId, a.name ?? null, a.capture ?? null]
    );
    await audit(c, ctx, "project.update", projectId, a);
    return { id: projectId, ...rows[0] };
  });
}

/** Deletes the project and every memory in it. The caller must repeat the project's name. */
export async function deleteProject(ctx: Ctx, project: string, input: unknown) {
  requireAdmin(ctx);
  const a = z.object({ confirm: z.string() }).parse(input ?? {});
  return tx(async (c) => {
    const { rows } = await c.query(`SELECT p.id, p.name FROM projects p WHERE p.organization_id = $1 AND ${PROJECT}`, [ctx.orgId, project]);
    if (!rows[0]) throw new NotFoundException("Workspace not found or not accessible");
    if (a.confirm !== rows[0].name) throw new BadRequestException("Type the workspace name to confirm");
    await c.query("DELETE FROM projects WHERE id = $1", [rows[0].id]);
    await audit(c, ctx, "project.delete", rows[0].id, { name: rows[0].name });
    return { deleted: rows[0].name };
  });
}

export const MemberInput = z.object({ email, role: z.enum(["admin", "member"]).default("member") });

export async function setProjectMember(ctx: Ctx, project: string, input: unknown) {
  const a = MemberInput.parse(input);
  return tx(async (c) => {
    const projectId = await manageProject(c, ctx, project);
    const u = await c.query("SELECT id FROM users WHERE email = $1", [a.email]);
    if (!u.rows[0]) throw new NotFoundException("No such organization member");
    // The composite FK rejects anyone who is not a member of this organization.
    await c.query(
      `INSERT INTO project_members (organization_id, project_id, user_id, role) VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
      [ctx.orgId, projectId, u.rows[0].id, a.role]
    );
    await audit(c, ctx, "project.member.set", projectId, { user: u.rows[0].id, role: a.role });
    return { project: projectId, email: a.email, role: a.role };
  });
}

export async function removeProjectMember(ctx: Ctx, project: string, userEmail: string) {
  return tx(async (c) => {
    const projectId = await manageProject(c, ctx, project);
    const { rows } = await c.query(
      "DELETE FROM project_members pm USING users u WHERE u.id = pm.user_id AND pm.project_id = $1 AND u.email = $2 RETURNING pm.user_id",
      [projectId, email.parse(userEmail)]
    );
    if (!rows[0]) throw new NotFoundException("Not a member of this workspace");
    await audit(c, ctx, "project.member.remove", projectId, { user: rows[0].user_id });
    return { removed: userEmail };
  });
}

export async function addRepository(ctx: Ctx, project: string, input: unknown) {
  const a = z.object({ remote: z.string().trim().min(3).max(500) }).parse(input);
  return tx(async (c) => {
    const projectId = await manageProject(c, ctx, project);
    const remote = normalizeRemote(a.remote);
    const { rows } = await c.query(
      "INSERT INTO repositories (organization_id, project_id, remote) VALUES ($1, $2, $3) RETURNING id",
      [ctx.orgId, projectId, remote]
    );
    await audit(c, ctx, "project.repository.add", projectId, { remote });
    return { id: rows[0].id, project: projectId, remote };
  });
}

export async function removeRepository(ctx: Ctx, project: string, repoId: string) {
  if (!uuid.safeParse(repoId).success) throw new NotFoundException("No such repository");
  return tx(async (c) => {
    const projectId = await manageProject(c, ctx, project);
    const { rows } = await c.query("DELETE FROM repositories WHERE id = $1 AND project_id = $2 RETURNING remote", [repoId, projectId]);
    if (!rows[0]) throw new NotFoundException("No such repository");
    await audit(c, ctx, "project.repository.remove", projectId, { remote: rows[0].remote });
    return { removed: rows[0].remote };
  });
}

// ---------- audit log ----------

export async function listAudit(ctx: Ctx, input: unknown) {
  requireAdmin(ctx);
  const a = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional() }).parse(input ?? {});
  const { rows } = await pool.query(
    `SELECT l.id::int, l.at, l.action, l.target_id, l.detail, u.email AS actor
       FROM audit_logs l LEFT JOIN users u ON u.id = l.user_id
      WHERE l.organization_id = $1 AND ($2::bigint IS NULL OR l.id < $2)
      ORDER BY l.id DESC LIMIT $3`,
    [ctx.orgId, a.before ?? null, a.limit]
  );
  return rows;
}
