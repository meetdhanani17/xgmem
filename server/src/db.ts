import fs from "node:fs";
import path from "node:path";
import pg from "pg";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: Number(process.env.DB_POOL_MAX ?? 10) });

export type Ctx = {
  userId: string;
  orgId: string;
  role: "owner" | "admin" | "member";
  tokenId?: string; // the credential used for this request
  kind?: "api" | "session" | "oauth";
};

/** One transaction with the caller's identity set transaction-locally, so RLS sees it and a
 * pooled connection never carries it into the next request. */
export async function withUser<T>(ctx: Ctx, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(
      "SELECT set_config('app.user_id', $1, true), set_config('app.org_id', $2, true), set_config('hnsw.iterative_scan', 'relaxed_order', true)",
      [ctx.userId, ctx.orgId]
    );
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Plain transaction for admin/identity tables (no memory content, so no RLS context needed). */
export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export const audit = (c: pg.PoolClient, ctx: Ctx, action: string, targetId: string | null, detail?: object) =>
  c.query("INSERT INTO audit_logs (organization_id, user_id, action, target_id, detail) VALUES ($1, $2, $3, $4, $5)", [
    ctx.orgId,
    ctx.userId,
    action,
    targetId,
    detail ? JSON.stringify(detail) : null,
  ]);

/** Applies pending migrations/*.sql in name order. The advisory lock lets several instances boot at once. */
export async function migrate() {
  const dir = path.join(__dirname, "..", "migrations");
  await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(7426001)");
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await c.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(f)) continue;
      await c.query(fs.readFileSync(path.join(dir, f), "utf8"));
      await c.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
    }
  });
}

/** RLS is only a safety net if the app role cannot bypass it. */
export async function assertSafeRole() {
  const { rows } = await pool.query("SELECT rolsuper OR rolbypassrls AS unsafe FROM pg_roles WHERE rolname = current_user");
  if (rows[0]?.unsafe)
    throw new Error("The database role is a superuser or has BYPASSRLS. Connect as a normal role (see db/init.sql).");
}
