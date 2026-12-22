import "./env"; // old XGMEM_* setting names still work
// Runs the knowledge graph sync once, now (the server also runs it daily by itself).
//   docker compose exec server node dist/graph-sync.js                  every space
//   docker compose exec server node dist/graph-sync.js --space <id> ...  only these spaces
// The server's worker then processes what it queued.
import { parseArgs } from "node:util";
import { assertSafeRole, migrate, pool } from "./db";
import { closeGraph } from "./knowledge/graph";
import { syncGraph } from "./knowledge/sync";

async function main() {
  await assertSafeRole();
  await migrate();
  const { values } = parseArgs({ options: { space: { type: "string", multiple: true } } });
  const r = await syncGraph({ spaces: values.space });
  if (r.skipped === "graph off") console.log("Knowledge graph is off (FLASHMEMORY_FALKORDB_URL or the engine is missing); nothing to do.");
  else if (r.skipped === "locked") console.log("A sync is already running; try again when it has finished.");
  else console.log(`Queued for the knowledge graph: ${r.backfilled} missing memories, ${r.reextracted} to extract again, ${r.retried} failed retried.`);
  await closeGraph();
  await pool.end();
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exit(1);
});
