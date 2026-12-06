// Creates the first organization and its owner, and prints the owner's API token once.
// Usage: npm run bootstrap -- --org "My Organization" --email owner@example.com [--name "Owner Name"]
import { parseArgs } from "node:util";
import { bootstrap } from "./admin";
import { assertSafeRole, migrate, pool } from "./db";

async function main() {
  const { values } = parseArgs({ options: { org: { type: "string" }, email: { type: "string" }, name: { type: "string" } } });
  if (!values.org || !values.email) throw new Error('Usage: npm run bootstrap -- --org "<name>" --email <owner email> [--name "<owner name>"]');
  await assertSafeRole();
  await migrate();
  const r = await bootstrap(values.org, values.email, values.name);
  console.log(`Organization ${r.orgId} created. Owner API token (shown once, store it in a secret manager):\n${r.token}`);
  await pool.end();
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
