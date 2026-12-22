import "./env"; // old XGMEM_* setting names still work
import "reflect-metadata";
import { bootstrap, issueToken } from "./admin";
import { createApp } from "./app";
import { startWorker } from "./capture";
import { startKnowledgeWorker } from "./knowledge/worker";
import { startDocumentWorker } from "./documents";
import { startGraphSync } from "./knowledge/sync";
import { assertSafeRole, migrate, pool, tx } from "./db";
import { warmModel } from "./embed";
import { webLink } from "./mail";

const inviteLink = (token: string) => webLink(`/invite/${token}`);

/** First boot only: when the database has no organization yet and FLASHMEMORY_ORG / FLASHMEMORY_ADMIN_EMAIL
 * are set, create them and print the admin's token once. */
async function firstBoot() {
  const org = process.env.FLASHMEMORY_ORG;
  const email = process.env.FLASHMEMORY_ADMIN_EMAIL;
  // ponytail: check-then-create; run one instance on first boot (a second would create a second org).
  if ((await pool.query("SELECT 1 FROM organizations LIMIT 1")).rows.length) return ownerInvites();
  if (!org || !email) return;
  const r = await bootstrap(org, email, process.env.FLASHMEMORY_ADMIN_NAME || undefined);
  console.log(
    [
      "",
      "=================================================================",
      ` FlashMemory first boot: created "${org}" with admin ${email}`,
      "",
      " Open this link to set your password and sign in (valid 7 days, works once):",
      ` ${inviteLink(r.invite)}`,
      "",
      " Admin API token, for scripts (shown only this once):",
      ` ${r.token}`,
      "=================================================================",
      "",
    ].join("\n")
  );
}

/** An owner who has never set a password (the first-boot log was lost, say) gets a fresh invite
 * link at every start, so nobody is locked out. Their older links stop working. */
async function ownerInvites() {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (u.id) u.id, u.email, om.organization_id
       FROM organization_members om JOIN users u ON u.id = om.user_id
      WHERE om.role = 'owner' AND u.password_hash IS NULL`
  );
  for (const r of rows) {
    const invite = await tx(async (c) => {
      await c.query("UPDATE api_tokens SET revoked_at = now() WHERE user_id = $1 AND kind = 'invite' AND revoked_at IS NULL", [r.id]);
      return issueToken(c, r.organization_id, r.id, "boot invite", "invite");
    });
    console.log(
      `\n ${r.email} has not set a password yet. Open this link to set it (valid 7 days, works once;` +
        `\n a new one is printed at every start until then):\n ${inviteLink(invite.token)}\n`
    );
  }
}

async function main() {
  await assertSafeRole();
  await migrate();
  await firstBoot();
  await warmModel();
  const app = await createApp();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, process.env.HOST ?? "0.0.0.0");
  console.log(`flashmemory-server listening on :${port}`);
  startWorker();
  startKnowledgeWorker();
  startDocumentWorker();
  startGraphSync();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
