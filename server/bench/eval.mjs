// Retrieval accuracy on a fake but realistic organization: three projects registered with different
// remote styles (scp-ssh, https, ssh with port), personal + organization memories, overlapping
// vocabulary across projects (retries, auth, caching) so scoping and ranking actually matter.
//
//   DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test node bench/eval.mjs
//   FLASHMEMORY_MIN_SIMILARITY=-1 ... disables the similarity floor (old behaviour) for comparison.
//   EVAL_OUT=/path/result.json writes the per-query results.
import fs from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("reflect-metadata");
const { createApp } = require("../dist/app.js");
const { migrate, pool } = require("../dist/db.js");
const { bootstrap } = require("../dist/admin.js");

await migrate();
const app = await createApp();
await app.listen(0, "127.0.0.1");
const base = await app.getUrl();
const run = Date.now().toString(36);
const as = (token) => async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
};
const ok = (r, what) => {
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

// ---------- organization ----------
const owner = as((await bootstrap(`Eval ${run}`, `owner-${run}@acme.test`)).token);
ok(await owner("POST", "/v1/admin/users", { email: `dev-${run}@acme.test` }), "add dev");
const dev = as(ok(await owner("POST", "/v1/tokens", { email: `dev-${run}@acme.test` }), "token").token);

const REMOTES = {
  payments: `git@github.com:Acme/payments-${run}.git`, // registered with scp-style ssh
  storefront: `https://github.com/acme/storefront-${run}`, // registered with https
  mobile: `ssh://git@gitlab.acme.dev:2222/apps/mobile-${run}.git`, // self-hosted, ssh on a custom port
};
for (const [name, remote] of Object.entries(REMOTES)) {
  ok(await owner("POST", "/v1/admin/projects", { name }), `project ${name}`);
  ok(await owner("PUT", `/v1/admin/projects/${name}/members`, { email: `dev-${run}@acme.test` }), `member ${name}`);
  ok(await owner("POST", `/v1/admin/projects/${name}/repositories`, { remote }), `repo ${name}`);
}

// ---------- memories ----------
// [key, where, kind, title, content]. `where` is a project name, "personal" or "organization".
const MEMORIES = [
  // payments
  ["pay-idem", "payments", "decision", "Stripe webhooks are idempotent via event id table",
    "Every Stripe webhook handler in src/webhooks/stripe.ts first inserts event.id into processed_events (unique index). On conflict we return 200 without doing anything, because Stripe redelivers events for up to 3 days and duplicates were double-crediting wallets in March."],
  ["pay-p2002", "payments", "gotcha", "Prisma P2002 on concurrent refunds",
    "Two refund requests for the same charge race and the second fails with PrismaClientKnownRequestError code P2002 on refunds_charge_id_key. src/refunds/service.ts catches it and returns 409 REFUND_IN_PROGRESS instead of 500."],
  ["pay-retry", "payments", "convention", "Payout retries: exponential backoff with jitter, max 6",
    "Failed payouts are retried by the BullMQ queue 'payouts' with exponential backoff (base 30s, factor 2, full jitter) and at most 6 attempts; after that the job goes to the payouts-dlq queue and pages on-call through PagerDuty service PAY-ONCALL."],
  ["pay-money", "payments", "convention", "Money is integer paise, never floats",
    "All amounts are stored and passed as integer minor units (paise for INR, cents for USD) in BIGINT columns. Use lib/money.ts formatMoney() for display. A float rounding bug once made GST totals off by one paisa on invoices."],
  ["pay-gst", "payments", "fact", "GST invoice numbering per financial year",
    "Invoice numbers follow INV/{FY}/{seq} where FY is like 2026-27 and seq resets every 1 April. The sequence lives in the invoice_counters table locked with SELECT ... FOR UPDATE so numbers have no gaps, which the auditor requires."],
  ["pay-razor", "payments", "decision", "Razorpay chosen over Cashfree for UPI",
    "We picked Razorpay for UPI collections in Nov 2026 because Cashfree's UPI intent flow broke on iOS 18 webviews and Razorpay settles T+1 instead of T+2. Cashfree code is still in src/gateways/cashfree but disabled behind the GATEWAY=razorpay env var."],
  ["pay-recon", "payments", "note", "Nightly settlement reconciliation job",
    "jobs/reconcile.ts runs at 02:30 IST, downloads the Razorpay settlement report, and matches by payment_id. Mismatches are written to recon_exceptions and summarized in the #payments-alerts Slack channel. Re-run a day with `npm run recon -- --date 2026-11-30`."],
  ["pay-test", "payments", "gotcha", "Payments tests need the Stripe CLI mock running",
    "Integration tests in test/webhooks hit a local stripe-mock on port 12111. Without it they hang for 30s per test and then time out. Start it with `docker compose up stripe-mock` before `npm test`."],
  // storefront
  ["web-isr", "storefront", "decision", "Product pages use ISR with 60s revalidate",
    "app/p/[slug]/page.tsx uses Next.js ISR with revalidate = 60 and on-demand revalidatePath from the catalog webhook. Fully dynamic rendering cost us 4x on Vercel during the Diwali sale; static with 60s staleness was acceptable to the business."],
  ["web-auth", "storefront", "convention", "Customer auth: OTP login, httpOnly session cookie",
    "Customers sign in with phone OTP (MSG91). The API sets a 30-day httpOnly, SameSite=Lax cookie named sid; the web app never stores tokens in localStorage. middleware.ts redirects /account/* to /login when sid is missing."],
  ["web-img", "storefront", "gotcha", "next/image remotePatterns must include the CDN",
    "Product images come from cdn.acme-assets.in. If a new bucket host is not added to images.remotePatterns in next.config.js, next/image throws 'hostname is not configured' only in production builds, not in dev."],
  ["web-cart", "storefront", "decision", "Cart lives server-side keyed by session",
    "The cart is stored in Redis (key cart:{sid}, TTL 14 days) instead of localStorage so a shopper sees the same cart on phone and laptop after login. Guest carts are merged into the user cart on login in api/cart/merge.ts."],
  ["web-tokens", "storefront", "convention", "Storefront design tokens",
    "Primary #1D4ED8, hover #1E3A8A, page background #F5F6F8, white cards with 12px radius. Green and red are reserved for open/closed store chips. Tokens live in tailwind.config.js; do not hardcode hex values in components."],
  ["web-seo", "storefront", "note", "Adding structured data to a store page",
    "Store pages emit LocalBusiness JSON-LD from components/seo/StoreJsonLd.tsx using address, geo and openingHoursSpecification from the store API. Validate with Google's Rich Results Test before shipping; missing priceRange triggers a warning only."],
  ["web-search", "storefront", "fact", "Product search is Meilisearch, not Postgres",
    "Search on the storefront queries Meilisearch index products_v3 with typo tolerance and a geo filter of 8 km around the shopper. The index is rebuilt from Postgres by the catalog-sync worker every 10 minutes and on product update events."],
  ["web-flaky", "storefront", "gotcha", "Playwright checkout test flakes on slow CI",
    "e2e/checkout.spec.ts flakes because the payment iframe loads after 5s on GitHub Actions. Use await expect(frame.locator('#pay')).toBeVisible({ timeout: 20000 }) rather than waitForTimeout."],
  // mobile
  ["mob-retry", "mobile", "convention", "Offline order sync retries with backoff",
    "Orders placed offline are queued in SQLite (expo-sqlite table pending_orders) and synced by syncQueue.ts when NetInfo reports a connection, retrying with backoff 2s, 4s, 8s up to 5 tries before showing a 'couldn't place order' banner."],
  ["mob-auth", "mobile", "convention", "Mobile auth tokens in SecureStore with refresh",
    "The app stores the access token (15 min) and refresh token (60 days) in expo-secure-store, never AsyncStorage. api/client.ts refreshes once on a 401 and logs out if the refresh fails."],
  ["mob-push", "mobile", "gotcha", "Push notifications need the FCM v1 service account",
    "Expo push for Android stopped working when Google turned off the legacy FCM API. Upload the FCM v1 service account JSON with `eas credentials` for the production profile; the old server key does nothing now."],
  ["mob-ota", "mobile", "decision", "OTA updates only for JS fixes, channel per release",
    "We use EAS Update with one channel per store release (production-1.8). Native changes (new modules, permissions, app.json plugins) always require a new store build; shipping them over OTA crashed 1.7.2 on launch."],
  ["mob-maps", "mobile", "fact", "Maps use react-native-maps with Google provider on both platforms",
    "Store locator uses react-native-maps with PROVIDER_GOOGLE on iOS too, so pins and styling match Android. The iOS Google Maps key is in app.config.ts under ios.config.googleMapsApiKey and is restricted to the bundle id."],
  ["mob-release", "mobile", "note", "Cutting a mobile release",
    "Bump version in app.config.ts, run `eas build --profile production --platform all`, then `eas submit`. Android goes to the internal track first for a day of smoke testing before promoting to production in Play Console."],
  ["mob-hermes", "mobile", "gotcha", "Intl.NumberFormat missing currency on Hermes",
    "On older Android devices Hermes lacks full Intl data, so Intl.NumberFormat('en-IN', {style:'currency'}) renders 'INR 1,234' instead of '₹1,234'. utils/formatPrice.ts formats rupees manually as a workaround."],
  // personal
  ["me-reviews", "personal", "preference", "I prefer small PRs and early returns",
    "Keep pull requests under about 300 changed lines, split refactors from behaviour changes, prefer early returns over nested if/else, and name booleans as questions (isOpen, hasStock)."],
  ["me-commit", "personal", "preference", "Commit message style",
    "Conventional commits (feat:, fix:, chore:) with an imperative subject under 72 characters and a body explaining why, not what."],
  ["me-tz", "personal", "fact", "I work in IST and deploy windows are evenings",
    "I'm in India (IST, UTC+5:30). Production deploys happen between 21:00 and 23:00 IST when order volume is lowest; never deploy on Friday evenings or during sale days."],
  // organization
  ["org-sec", "organization", "convention", "Secrets only in Doppler, never in .env commits",
    "All services read secrets from Doppler (project per service, config per environment). .env files are gitignored and only hold non-secret defaults. Leaked keys must be rotated within 1 hour and reported in #security."],
  ["org-oncall", "organization", "fact", "On-call rotation and escalation",
    "Weekly on-call rotation changes Monday 10:00 IST in PagerDuty. Sev-1 means checkout or payments down: acknowledge within 5 minutes, post in #incidents, and write a postmortem within 48 hours."],
  ["org-node", "organization", "decision", "Standard runtime is Node 22 LTS with pnpm",
    "All backend services run Node 22 LTS and use pnpm 9 workspaces; npm and yarn lockfiles are rejected by CI. Upgrade to the next LTS is planned for April 2027."],
  ["org-logs", "organization", "convention", "Structured logging with pino and request ids",
    "Log JSON with pino, include requestId (from the x-request-id header, generated if missing) and userId when known. Never log full card numbers, OTPs or Aadhaar numbers; the pino redact config in @acme/logger handles common paths."],
];

const ids = {};
for (const [key, where, kind, title, content] of MEMORIES) {
  const body = { title, content, kind };
  if (where === "personal" || where === "organization") body.scope = where;
  else body.repo = REMOTES[where];
  const who = where === "organization" ? owner : dev; // only admins write organization memory
  const r = ok(await who("POST", "/v1/memories", body), `save ${key}`);
  ids[key] = r.id;
}

// A memory that changes: the latest version must win and the old one must disappear.
const old = ok(await dev("POST", "/v1/memories", { repo: REMOTES.storefront, kind: "fact", title: "Free delivery threshold",
  content: "Orders above ₹299 get free delivery; below that a ₹25 delivery fee is added in api/checkout/fees.ts." }), "save threshold");
const upd = ok(await dev("PUT", `/v1/memories/${old.id}`, {
  content: "Orders above ₹499 get free delivery (raised from ₹299 on 1 Dec 2026); below that a ₹35 delivery fee is added in api/checkout/fees.ts." }), "update threshold");
ids["web-fee"] = upd.id;
ids["web-fee-old"] = old.id;

// ---------- queries ----------
// [category, query, expected key (or null = should return nothing), where the agent is]
const Q = [
  // paraphrase: little or no word overlap with the memory
  ["paraphrase", "why don't duplicate stripe events charge twice", "pay-idem", "payments"],
  ["paraphrase", "what happens when two people refund the same order at once", "pay-p2002", "payments"],
  ["paraphrase", "how many times do we try again when sending money to a seller fails", "pay-retry", "payments"],
  ["paraphrase", "should I use decimals for prices", "pay-money", "payments"],
  ["paraphrase", "why did we go with razorpay", "pay-razor", "payments"],
  ["paraphrase", "tests freeze for half a minute and time out", "pay-test", "payments"],
  ["paraphrase", "how fresh is the product detail page", "web-isr", "storefront"],
  ["paraphrase", "where do we keep the login token in the browser", "web-auth", "storefront"],
  ["paraphrase", "images break only after deploying", "web-img", "storefront"],
  ["paraphrase", "why does my basket show up on another device", "web-cart", "storefront"],
  ["paraphrase", "which brand colours should buttons use", "web-tokens", "storefront"],
  ["paraphrase", "what powers typo-tolerant product lookup", "web-search", "storefront"],
  ["paraphrase", "checkout end to end test is unreliable in CI", "web-flaky", "storefront"],
  ["paraphrase", "what happens to orders when the phone has no internet", "mob-retry", "mobile"],
  ["paraphrase", "where should the app keep credentials", "mob-auth", "mobile"],
  ["paraphrase", "android notifications stopped arriving", "mob-push", "mobile"],
  ["paraphrase", "can I ship a new native module with an over the air update", "mob-ota", "mobile"],
  ["paraphrase", "rupee symbol shows as INR on old android phones", "mob-hermes", "mobile"],
  ["paraphrase", "how do I publish a new version of the app to the stores", "mob-release", "mobile"],
  // exact identifiers and specific values
  ["exact", "P2002 refunds_charge_id_key", "pay-p2002", "payments"],
  ["exact", "processed_events", "pay-idem", "payments"],
  ["exact", "payouts-dlq", "pay-retry", "payments"],
  ["exact", "invoice_counters FOR UPDATE", "pay-gst", "payments"],
  ["exact", "recon_exceptions", "pay-recon", "payments"],
  ["exact", "products_v3", "web-search", "storefront"],
  ["exact", "remotePatterns", "web-img", "storefront"],
  ["exact", "pending_orders syncQueue", "mob-retry", "mobile"],
  ["exact", "googleMapsApiKey", "mob-maps", "mobile"],
  ["exact", "eas credentials FCM v1", "mob-push", "mobile"],
  // same topic exists in several projects: the current project's memory must win
  ["disambiguation", "retry backoff policy", "pay-retry", "payments"],
  ["disambiguation", "retry backoff policy", "mob-retry", "mobile"],
  ["disambiguation", "how is auth token stored", "web-auth", "storefront"],
  ["disambiguation", "how is auth token stored", "mob-auth", "mobile"],
  // personal and organization memories are visible from any project
  ["cross-scope", "how big should my pull requests be", "me-reviews", "mobile"],
  ["cross-scope", "commit message format", "me-commit", "payments"],
  ["cross-scope", "when is it safe to deploy to production", "me-tz", "storefront"],
  ["cross-scope", "where do API keys and passwords go", "org-sec", "storefront"],
  ["cross-scope", "who do I page when checkout is down", "org-oncall", "mobile"],
  ["cross-scope", "which node version and package manager", "org-node", "payments"],
  ["cross-scope", "can I log the OTP for debugging", "org-logs", "storefront"],
  // updated memory: the new version must be found, the old one never returned
  ["updated", "minimum order value for free delivery", "web-fee", "storefront"],
  ["updated", "delivery fee amount", "web-fee", "storefront"],
  // should return nothing
  ["negative", "adadasdasdadasdadasd", null, "payments"],
  ["negative", "asdf qwer zxcv", null, "storefront"],
  ["negative", "xyz123 lorem ipsum", null, "mobile"],
  ["negative", "best recipe for paneer butter masala", null, "storefront"],
  ["negative", "who won the cricket world cup", null, "payments"],
  ["negative", "kubernetes helm chart ingress annotations", null, "mobile"],
  ["negative", "how do I train a pytorch model on GPU", null, "payments"],
];

const keyOf = Object.fromEntries(Object.entries(ids).map(([k, v]) => [v, k]));
const projectOfKey = Object.fromEntries(MEMORIES.map(([k, w]) => [k, w]));
projectOfKey["web-fee"] = projectOfKey["web-fee-old"] = "storefront";

const results = [];
for (const [cat, q, want, where] of Q) {
  const r = ok(await dev("GET", `/v1/memories/search?q=${encodeURIComponent(q)}&repo=${encodeURIComponent(REMOTES[where])}&limit=10`), q);
  const got = r.map((m) => keyOf[m.id] ?? "?");
  const rank = want ? got.indexOf(want) + 1 : 0;
  const leaked = got.filter((k) => ["payments", "storefront", "mobile"].includes(projectOfKey[k]) && projectOfKey[k] !== where);
  results.push({ cat, q, want, where, got: got.slice(0, 5), returned: got.length, rank, staleReturned: got.includes("web-fee-old"), leaked });
}

// ---------- remote URL variants ----------
// Each is a way a teammate's clone might be configured. `expect`: should it resolve to the project?
const P = `payments-${run}`;
const VARIANTS = [
  ["scp ssh (as registered)", `git@github.com:Acme/${P}.git`, true],
  ["https with .git", `https://github.com/acme/${P}.git`, true],
  ["https no .git", `https://github.com/acme/${P}`, true],
  ["https trailing slash", `https://github.com/acme/${P}/`, true],
  ["different case", `https://GitHub.com/ACME/${P.toUpperCase()}.git`, true],
  ["ssh:// url", `ssh://git@github.com/acme/${P}.git`, true],
  ["ssh:// with port", `ssh://git@github.com:22/acme/${P}.git`, true],
  ["https with token", `https://x-access-token:ghs_abc123@github.com/acme/${P}.git`, true],
  ["http (not https)", `http://github.com/acme/${P}.git`, true],
  ["git:// protocol", `git://github.com/acme/${P}.git`, true],
  ["no scheme", `github.com/acme/${P}`, true],
  ["www.github.com", `https://www.github.com/acme/${P}`, true],
  ["ssh host alias (multi-account)", `git@github-work:acme/${P}.git`, true],
  ["trailing newline", `https://github.com/acme/${P}.git\n`, true],
  ["different repo", `git@github.com:acme/payments-other-${run}.git`, false],
];
const remoteResults = [];
for (const [label, remote, expect] of VARIANTS) {
  const s = await dev("GET", `/v1/memories/search?q=${encodeURIComponent("processed_events stripe webhook")}&repo=${encodeURIComponent(remote)}&limit=5`);
  const resolved = s.status === 200 && s.body.some((m) => m.id === ids["pay-idem"]);
  remoteResults.push({ label, remote: remote.trim(), expect, resolved, pass: resolved === expect });
}
// Saving from an unregistered remote: where does it go?
const stray = ok(await dev("POST", "/v1/memories", { repo: `git@github.com:acme/not-registered-${run}.git`, title: "Saved from an unregistered remote", content: "Where does this land?" }), "stray save");

// ---------- report ----------
const cats = [...new Set(results.map((r) => r.cat))];
const summary = {};
for (const c of cats) {
  const rs = results.filter((r) => r.cat === c);
  if (c === "negative") {
    summary[c] = { n: rs.length, empty: rs.filter((r) => r.returned === 0).length, avgReturned: +(rs.reduce((s, r) => s + r.returned, 0) / rs.length).toFixed(1) };
  } else {
    summary[c] = {
      n: rs.length,
      hit1: rs.filter((r) => r.rank === 1).length,
      hit3: rs.filter((r) => r.rank >= 1 && r.rank <= 3).length,
      mrr: +(rs.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / rs.length).toFixed(3),
      avgReturned: +(rs.reduce((s, r) => s + r.returned, 0) / rs.length).toFixed(1),
    };
  }
}
const pos = results.filter((r) => r.want);
const overall = {
  minSimilarity: process.env.FLASHMEMORY_MIN_SIMILARITY ?? "default",
  hit1: +(pos.filter((r) => r.rank === 1).length / pos.length).toFixed(3),
  hit3: +(pos.filter((r) => r.rank >= 1 && r.rank <= 3).length / pos.length).toFixed(3),
  mrr: +(pos.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / pos.length).toFixed(3),
  negativesEmpty: summary.negative.empty / summary.negative.n,
  leaks: results.reduce((s, r) => s + r.leaked.length, 0),
  staleReturned: results.filter((r) => r.staleReturned).length,
  remotesPassed: remoteResults.filter((r) => r.pass).length,
  remotesTotal: remoteResults.length,
  unregisteredSaveLandedIn: stray.space,
  unregisteredSaveWarned: Boolean(stray.notice),
};

console.log("\nOverall:", JSON.stringify(overall));
console.table(summary);
console.log("\nMisses (expected memory not ranked first):");
for (const r of results.filter((r) => r.want && r.rank !== 1)) console.log(` [${r.cat}] "${r.q}" (from ${r.where}) want ${r.want}, rank ${r.rank || "—"}; got ${r.got.join(", ") || "nothing"}`);
console.log("\nNegatives that returned something:");
for (const r of results.filter((r) => !r.want && r.returned)) console.log(` "${r.q}" -> ${r.returned}: ${r.got.join(", ")}`);
console.log("\nRemote variants:");
for (const r of remoteResults) console.log(` ${r.pass ? "PASS" : "FAIL"}  ${r.label.padEnd(32)} ${r.remote}  (expected ${r.expect ? "resolve" : "no match"}, got ${r.resolved ? "resolved" : "not resolved"})`);
console.log(`\nSave from an unregistered remote landed in: ${stray.space}; notice: ${stray.notice ?? "none"}`);

if (process.env.EVAL_OUT) fs.writeFileSync(process.env.EVAL_OUT, JSON.stringify({ overall, summary, results, remoteResults }, null, 2));
await app.close();
await pool.end();
