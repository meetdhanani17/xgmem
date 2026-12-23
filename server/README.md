# flashmemory-server

Central memory server for AI coding agents. Personal, organization and project memories live on
one server; Codex, Cursor, Claude Code and any MCP client share them over a hosted MCP endpoint.

- **NestJS** API + **hosted MCP** (Streamable HTTP, stateless) at `POST /mcp`
- **Postgres** is the system of record: canonical records, pgvector semantic search, full-text
  exact-term search, fused with Reciprocal Rank Fusion; plus the knowledge graph's source archive
  and event ledger
- **FalkorDB** serves the **knowledge graph** (entities, facts, claims with history and evidence),
  built from memories and documents by the memory extractor engine; rebuildable from Postgres
  (see [Knowledge graph](#knowledge-graph))
- **Authorization** in the API (`xg_spaces()`), with **row-level security** as defense in depth
- **Embeddings** run in-process (bge-small-en-v1.5, ONNX, CPU); memory text never leaves the server — on a pool of worker threads (`FLASHMEMORY_EMBED_WORKERS`, default half the CPUs, ~160 MB each) so inference never blocks request handling

## Access model

| Space                        | Who reads            | Who writes                                    |
| ---------------------------- | -------------------- | --------------------------------------------- |
| personal (per user, per org) | the user             | the user                                      |
| organization                 | every org member     | org owners/admins (saved as `ADMIN_APPROVED`) |
| project                      | project members only | project members                               |

Org membership grants **no** project access. Search scope `default` = personal + organization +
current project; `all` = every space the caller can read (cross-project). Identity comes only from
the API token; `project`/`repo` arguments are hints that are always membership-checked.

Updates never overwrite: they create a new version that supersedes the old one. `forget` deletes a
memory and all its versions. Every write, search and admin action is in `audit_logs` (ids only).

## Run (local or on a server)

Only Docker is required.

```sh
cp .env.example .env            # set FLASHMEMORY_ORG, FLASHMEMORY_ADMIN_EMAIL, and real passwords on a server
docker compose up -d
docker compose logs server      # first boot prints the admin's invite link and an API token, once
```

The dashboard (`../web`, Next.js) is deployed separately; set `FLASHMEMORY_WEB_URL` to its address so the
first-boot invite link points at it.

That starts Postgres 17 + pgvector, creates the database and app role, applies migrations,
creates your organization and admin on the first boot, and serves the API + MCP on `:3000`.
The embedding model is baked into the image, so nothing is downloaded at runtime. Both
containers restart automatically. Data lives in the `xgmem_pgdata` volume.

- Organization, admin and passwords are read only when the volume is empty. To start over:
  `docker compose down -v` (deletes all memories), then `up -d` again.
- Put TLS in front for a server (ALB, Caddy, nginx). Tokens are bearer secrets.
- Sign-up is open by default: anyone can create an account at `/signup` on the dashboard. They
  get their own workspace, where they create projects and invite people. Set `FLASHMEMORY_SMTP_URL`
  (and `FLASHMEMORY_MAIL_FROM`) so sign-up and password-reset emails are actually sent. Without it, the email is
  printed in `docker compose logs server`. `FLASHMEMORY_ALLOW_SIGNUP=false` makes the server invite-only.
- Managed Postgres instead (RDS etc.): run the SQL in `db/init.sh` as a superuser, then run only
  the `server` image with `DATABASE_URL`. The app role must not be superuser or have `BYPASSRLS`;
  the server refuses to start if it is.

Tests use the separate `xgmem_test` database in the same container:

```sh
DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test npm test
```

## API

Three bearer credentials, all random and stored only as SHA-256: **API tokens** (`fmm_…`, for
agents, no expiry), **sessions** (`xgs_…`, dashboard login, 7 days) and **invites** (`xgi_…`,
one-time set-password link, 7 days; never accepted as an API credential), plus **OAuth** tokens
for apps that sign in instead (`xgo_…` access, 1 hour, accepted only on `/mcp`; `xgr_…` refresh,
30 days, rotated on every use).

Without a credential:

| Route                                                      |                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/auth/login` `{email, password, organizationId?}` | session; 10 failures per email lock it for 15 min                                                                                                                                                                       |
| `GET /v1/auth/options`                                     | `{signup}`: whether self-service sign-up is on                                                                                                                                                                          |
| `POST /v1/auth/signup` `{email, name?, workspace?}`        | `202`; emails a one-time link (an invite into a new workspace of their own) to confirm and set a password. A taken email gets a password-reset email instead, with the same answer. Off with `FLASHMEMORY_ALLOW_SIGNUP=false` |
| `POST /v1/auth/forgot` `{email}`                           | `202`; emails a one-time link to set a new password (also resends a lost invite). Same answer for unknown emails; works with sign-up off. Sign-up and forgot share a limit of 3 emails per address per 15 min           |
| `GET /v1/auth/invite/:token`                               | who an invite is for                                                                                                                                                                                                    |
| `POST /v1/auth/invite` `{token, password, name?}`          | set password, end other sessions, get a session                                                                                                                                                                         |

With `Authorization: Bearer <token or session>`:

A **workspace** groups the memories of one client, campaign, deal pipeline, team, product or codebase; it is stored as a project, so admin routes keep the `/projects` path and `project` is accepted wherever `workspace` is. Memory `kind` is one of `note`, `fact`, `decision`, `preference`, `person`, `task` (the older `convention` and `gotcha` are still accepted). Space labels are `personal`, `organization` and `workspace:<name>`.

| Route                                                                                                    |                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /v1/me`                                                                                             | caller and role                                                                                     |
| `POST /v1/auth/logout`, `POST /v1/auth/switch {organizationId}`, `PUT /v1/auth/password {current, next}` | session                                                                                             |
| `GET/POST /v1/orgs`, `PATCH /v1/org {name}`, `DELETE /v1/org {confirm}`                                  | list/create orgs; rename (admin); delete (owner, repeat the name)                                   |
| `GET /v1/spaces`, `GET /v1/memories?space=&limit=&before=`                                               | readable spaces (`{id, space, kind, name}`); browse one                                             |
| `POST /v1/memories` | `{title, content, kind?, scope?, workspace?, repo?, applies_to?, origin?, keep_separate?}`; returns `action`: `created`, `updated` (it said the same as an existing memory, which is now its previous version) or `already_saved` |
| `GET /v1/memories/search?q=&scope=&workspace=&repo=&limit=`                                                | memories by text, meaning and what the knowledge graph links; `notes` say what is outdated or only planned, `duplicates` lists near-copies left out |
| `GET /v1/memories/duplicates` | groups of likely duplicates in spaces you can write, with the one suggested to keep; changes nothing |
| `POST /v1/memories/duplicates/merge {keep, remove[]}`, `POST …/dismiss {ids[]}` | keep one and retire the others (not deleted), or mark them as not duplicates |
| `POST /v1/memories/:id/separate` | undo a merge or an automatic update: the older memory is current again |
| `GET/PUT/DELETE /v1/memories/:id`                                                                        | read, new version, forget (also rejects a pending memory)                                           |
| `GET /v1/inbox`, `POST /v1/memories/:id/approve {title?, content?, kind?}`                               | extracted memories waiting for review; approve with edits                                           |
| `POST /v1/documents?filename=&workspace=&scope=` (body: the file, `application/octet-stream`)            | import a PDF, Word (.docx/.doc), .txt or .md file (≤ 10 MB): `202`; its text is redacted and an LLM extracts memories into the space in the background (needs `OPENROUTER_API_KEY`). The file is not kept. |
| `GET /v1/documents`, `GET /v1/documents/:id`                                                             | your imports and their progress; one import with the memories saved from it |
| `GET /v1/playground/options`                                                                             | Playground: whether the free model is available (server OpenRouter key), its name and hourly limit |
| `POST /v1/playground/models` `{provider, apiKey?}`                                                       | chat models a key can use, listed live by the provider (`anthropic`, `openai`, `gemini`, `free`) |
| `POST /v1/playground/chat` `{provider, apiKey?, model?, messages, scope?, workspace?}`                   | searches your memories and facts, asks the model with them as numbered sources, returns `{answer, sources, facts, timing}`. The key is used for that request only: never stored or logged |
| `GET /v1/context?repo=&project=&q=&limit=`                                                               | short text block for agent hooks: search results for `q`, else recent decisions/conventions/gotchas |
| `POST /v1/capture {sessionId, agent, repo?, content, end?}`                                              | agent hooks send session turns; `202`, `{enabled:false}` when capture is off                        |
| `GET/POST /v1/tokens`, `DELETE /v1/tokens/:id`                                                           | own API tokens; admins may `POST {email}` for a member                                              |
| `GET /v1/projects`, `GET /v1/projects/:project`                                                          | your projects (admins: all), with members and repositories                                          |
| `GET/POST /v1/admin/users`, `POST /v1/admin/users/:email/invite`, `DELETE /v1/admin/users/:email`        | members; adding a new one returns an invite; re-invite = password reset                             |
| `POST /v1/admin/projects {name}`, `PATCH/DELETE /v1/admin/projects/:project`                             | create, rename / `{capture: false}` turns capture off, delete (repeat the name)                     |
| `PUT /v1/admin/projects/:project/members {email, role?}`, `DELETE …/members/:email`                      | project members                                                                                     |
| `POST /v1/admin/projects/:project/repositories {remote}`, `DELETE …/repositories/:id`                    | link git remotes                                                                                    |
| `GET /v1/admin/audit?limit=&before=`                                                                     | audit log (admins)                                                                                  |

OAuth 2.1 for MCP clients (MCP authorization spec), without a credential: `GET
/.well-known/oauth-protected-resource`, `GET /.well-known/oauth-authorization-server`, `POST
/oauth/register` (dynamic client registration; redirect URIs must be https or loopback http),
`GET /oauth/authorize` (code flow, PKCE S256 required; sends the browser to the dashboard's
`/oauth/consent` page), `POST /oauth/token` (form-encoded `authorization_code` / `refresh_token`).
An unauthenticated `/mcp` call answers `401` with `WWW-Authenticate: Bearer resource_metadata=…`.
With a dashboard session: `GET /v1/oauth/requests/:id`, `POST …/approve|deny`, `GET /v1/oauth/apps`,
`DELETE /v1/oauth/apps/:clientId` (disconnect). Set `FLASHMEMORY_PUBLIC_URL` to this API's public address.

## Connect agents

**ChatGPT, grok.com, Claude.ai** (no token): add a custom connector / MCP server with the URL
`https://xgmem.example.com/mcp`, choose OAuth if asked, and sign in and approve on the dashboard.
They have no hooks: memory works through the tools.

**Claude Code**: the plugin in `plugins/flashmemory`. **Codex, Cursor, Grok Build**: `node
plugins/flashmemory/scripts/setup.mjs all` adds the MCP server and the hooks (see the plugin README).
MCP tools only, by hand:

Each developer gets a token (`POST /v1/tokens`) and keeps it in `FLASHMEMORY_TOKEN`.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.flashmemory]
url = "https://xgmem.example.com/mcp"
bearer_token_env_var = "FLASHMEMORY_TOKEN"
```

Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "flashmemory": {
      "url": "https://xgmem.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:FLASHMEMORY_TOKEN}" }
    }
  }
}
```

Claude Code:

```sh
claude mcp add --transport http FlashMemory https://xgmem.example.com/mcp --header "Authorization: Bearer $FLASHMEMORY_TOKEN"
```

## Automatic capture

Off until `OPENROUTER_API_KEY` is set in `.env` (the key lives only there). Agent hooks send each
turn to `POST /v1/capture`; secrets and `<private>…</private>` blocks are redacted before
anything is stored. A session is processed when the hook sends `end: true` or after
`FLASHMEMORY_CAPTURE_IDLE_MINUTES` (30) without new turns: the worker sends the transcript to
`FLASHMEMORY_EXTRACT_MODEL` on OpenRouter, saves what it extracts as **pending** memories (personal, or
the project when the repo is linked; never org-wide), skips near-duplicates, and deletes the
transcript. Pending memories are not searchable until approved in the dashboard inbox. With
`FLASHMEMORY_AUTO_APPROVE_CONFIDENCE` set (e.g. 0.85), memories the model rates at least that confident are
saved as active straight away; the rest still wait in the inbox. Admins can
turn capture off per project. Explicit saves over MCP never depend on any of this.

Free OpenRouter models may log prompts; pick a model whose data policy fits code you send.

## Claude Code plugin

`plugins/flashmemory` adds the MCP tools and four hooks: session start loads context for the repo,
each prompt adds matching memories, each finished turn is sent to capture (async), session end
closes it. Hooks fail open: a slow or down server never blocks Claude Code.

```sh
claude plugin marketplace add meetdhanani17/xgmem --sparse .claude-plugin plugins   # or a local checkout path
claude plugin install flashmemory@flashmemory --config server_url=https://xgmem.example.com --config api_token=<token>
```

## Knowledge graph

Needs FalkorDB (the `falkordb` service in `docker compose`) and the **knowledge engine**, a separate
compiled component (memory extractor, reconciliation, ranking) that is not in this repository: put
its `.node` build in [`server/engine/`](engine/README.md) (`npm run engine:fetch` downloads the release
build, `npm run engine:build` builds it from a local checkout with Rust) or set `FLASHMEMORY_ENGINE`. Without either, or
with `FLASHMEMORY_FALKORDB_URL=` (empty), the graph is off and everything else works as before. Memories
stay the primary record. The graph turns them
into knowledge that can be reconciled: what is true now, what changed and when, which sources say so,
and where they disagree.

New and changed memories reach the graph within seconds. A daily check (`FLASHMEMORY_GRAPH_SYNC_HOURS`,
default 24; `npm run graph:sync` runs it now) repairs what that misses, in every space: memories with no
graph entry yet, sources extracted without an LLM (once a key is set) or by an older extractor, and
failed updates. At most `FLASHMEMORY_GRAPH_SYNC_MAX` (1000) are queued per run, since each costs an LLM call.

```
memory save/update/approve/forget, POST /v1/knowledge/ingest
  │  same transaction: kg_sources (original text) + kg_events (outbox)            Postgres
  ▼
worker (per space in order, spaces in parallel, at-least-once, retries, dead letter)
  1. extract     chunks · identifiers (paths, CONFIG_KEYS, code names) · LLM: entities,
                 aliases, claims (subject, predicate, value, scope, valid time,
                 confidence, importance, verified evidence quote)              engine
  2. reconcile   resolve entities (exact name/alias, then unambiguous fuzzy) · match
                 facts · reinforce / supersede / dispute / history             engine
  3. apply       idempotent MERGE writes, one graph per space    src/knowledge/store.ts   FalkorDB
  ▼
retrieval   exact entity/identifier → full-text + vector → 1-hop expansion →
            status/context filter → rank (similarity, graph, evidence,
            importance, freshness; exact identifiers first)              …/retrieve.ts + engine
```

- **Graph model:** `(:Entity)-[:HAS_FACT]->(:Fact {predicate, scope})-[:HAS_CLAIM]->(:Claim)`,
  `(:Claim)-[:SUPPORTED_BY {quote}]->(:Chunk)-[:PART_OF]->(:Source)`, `SUPERSEDES`,
  `CONTRADICTS`, `RELATED_TO`, `MENTIONS`, `(:Alias)-[:RESOLVES_TO]->(:Entity)`.
- **Claim statuses:** `ACTIVE`, `SUPERSEDED` (a later value replaced it: later valid time, an
  explicit change, or an edit of the memory that said it), `DISPUTED` (incompatible values with no
  basis to pick one: both kept, linked, flagged in every answer), `HISTORICAL` (true before the
  current value, stated as past, or dropped by an edit), `PLANNED` (a plan: never replaces what holds
  now), `UNVERIFIED` (low confidence). New information never
  silently overwrites old; valid time and observation time are kept separately.
- **Trust** (`src/knowledge/trust.ts`) is separate from the extractor's confidence, which only says how
  clearly a text states something. It looks at who stands behind a claim (a person, a checked source, a
  document, an assistant), whether an exact quote was found, how many *independent* sources agree
  (reworded copies count once) and whether others disagree. `trust` gives `level` (high/medium/low), the
  reasons, `lastConfirmed`, and `stale` after `FLASHMEMORY_STALE_DAYS` (180) without confirmation.
- **Questions about a kind of thing** ("my projects", "which books", "our tools") name no entity, so they
  are answered from entities of that type, taking turns so one well-documented project does not fill the list.
- **Forget** is a real delete: chunks, and claims no other source supports, go; a value the forgotten
  claim had superseded or disputed becomes current again.
- **Without an LLM key** the graph still holds chunks, vectors and identifier entities: exact lookups
  (`GPU_POOL_SIZE`, `src/payments/charge.ts`) and passages work; claims need extraction.
- **The model proposes, the engine decides.** Extraction output is schema-validated and capped; a
  claim must name a listed entity; an evidence quote not found in the source is dropped and the
  claim's confidence lowered. Graph names come from space ids, never from input.
- **Isolation:** one graph per space, reached only through `xg_spaces()`, like memories. Personal
  sources tied to a project (`applies_to`) are filtered by location like memory search.
- **Rebuild** (`POST /v1/knowledge/rebuild {space}`) drops the space's graph and replays its sources
  from Postgres using the stored extractions (no new LLM calls; `reextract: true` to redo them). It
  also backfills memories saved before the graph was on.
- Thresholds (`FLASHMEMORY_KG_*`, read by the engine) are starting heuristics: calibrate on your data.
- The server makes the LLM calls (its key, its rate budget, `FLASHMEMORY_EXTRACT_PER_MINUTE`); the engine
  writes the prompts and validates the replies. `src/knowledge/engine.ts` is the interface.

| Route                                               |                                                              |
| --------------------------------------------------- | ------------------------------------------------------------ |
| `GET /v1/knowledge/search?q=&scope=&project=&repo=&limit=&history=` | claims (status, valid time, evidence) + passages; `pending` = changes not yet in the graph |
| `GET /v1/knowledge/entities?space=&q=&type=&limit=&offset=` | entities of a space for browsing, most known first, with counts (current, changed, conflicting, mentions) and a count per type |
| `GET /v1/knowledge/graph?space=&limit=&together=`   | nodes (the entities with the most knowledge, up to `limit`, default 150) and links: current relations between them, and "mentioned together" links unless `together=false` |
| `GET /v1/knowledge/entities/:id?space=`             | entity, aliases, every claim, `facts` (claims grouped by property, oldest value first), relations, mentioning sources |
| `GET /v1/knowledge/claims/:id/history?space=`       | every value the fact has had, oldest first                  |
| `GET /v1/knowledge/sources/:id`                     | original text and its events                                |
| `POST /v1/knowledge/ingest {title, content, scope?, project?, repo?, applies_to?, observed_at?}` | add a document (up to 200k chars); same text twice = stored once |
| `POST /v1/knowledge/rebuild {space, reextract?}`    | rebuild a space's graph (needs write access)                |
| `GET /v1/knowledge/status`                          | per space: revision, pending, dead events, last error       |

MCP has `find_duplicates` and `merge_duplicates` (for groups the user agreed to). With the graph on it
adds `search_knowledge`, `knowledge_history` and `ingest_document`, and `search_memory` appends
the top current claims. Tests: with the engine installed, `FLASHMEMORY_FALKORDB_URL=redis://localhost:6380`
(any FalkorDB, e.g. `docker run -p 6380:6379 falkordb/falkordb:6.2.1`) together with `DATABASE_URL`
runs `test/knowledge*.test.mjs` against real FalkorDB; without the engine they are skipped.

Not yet: hierarchical summaries and coverage scoring, SQS instead of the Postgres queue, S3 for
source text, read replicas and multi-endpoint placement (`kg_partitions.endpoint` is ready for it).

## Duplicates

A save is compared with the closest memories in the same space (`src/dedupe.ts`). Closeness in meaning only
picks candidates (cosine ≥ 0.9, or ≥ 0.8 under the same title); the words decide, because "60 requests" and
"120 requests", or "light theme" and "dark theme", are as close as true rewordings:

- **nothing new:** the existing memory is kept and marked confirmed today;
- **the same thing reworded, or a new value under the same title:** it becomes the next version, history kept;
- **a different name, number, negation or swapped word:** both are kept.

An assistant's conclusion never replaces what a person stated. When unsure, both are kept and the pair shows up
in the dashboard under Memories → Review duplicates, where a person merges or keeps them. Nothing is deleted by a
merge, and *Restore this memory* undoes a merge or an automatic update.

`bench/quality.mjs` checks duplicates, relevance, recall, trust and time on invented records (needs the engine and
FalkorDB; seconds to run, no LLM calls).

## Load test

`bench/load.cjs` times the embedder and the main routes against a running server, and probes
`/health` during each phase to show event-loop stalls. Run it against the test database (commands at
the top of the file; `BENCH_SCALE=0.2` for a quick run). It never calls the LLM.

## Not in v1 (add when needed)

Promotion workflow (project → org) ·
SSO/OIDC · separate search engines
(Qdrant/OpenSearch) — only if an evaluation set shows Postgres falls short.
