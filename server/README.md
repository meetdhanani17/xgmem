# xgmem-server

Central memory server for AI coding agents. Personal, organization and project memories live on
one server; Codex, Cursor, Claude Code and any MCP client share them over a hosted MCP endpoint.

- **NestJS** API + **hosted MCP** (Streamable HTTP, stateless) at `POST /mcp`
- **Postgres** is the only datastore: canonical records, pgvector semantic search, full-text
  exact-term search, fused with Reciprocal Rank Fusion
- **Authorization** in the API (`xg_spaces()`), with **row-level security** as defense in depth
- **Embeddings** run in-process (bge-small-en-v1.5, ONNX, CPU); memory text never leaves the server — on a pool of worker threads (`XGMEM_EMBED_WORKERS`, default half the CPUs, ~160 MB each) so inference never blocks request handling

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
cp .env.example .env            # set XGMEM_ORG, XGMEM_ADMIN_EMAIL, and real passwords on a server
docker compose up -d
docker compose logs server      # first boot prints the admin's invite link and an API token, once
```

The dashboard (`../web`, Next.js) is deployed separately; set `XGMEM_WEB_URL` to its address so the
first-boot invite link points at it.

That starts Postgres 17 + pgvector, creates the database and app role, applies migrations,
creates your organization and admin on the first boot, and serves the API + MCP on `:3000`.
The embedding model is baked into the image, so nothing is downloaded at runtime. Both
containers restart automatically. Data lives in the `xgmem_pgdata` volume.

- Organization, admin and passwords are read only when the volume is empty. To start over:
  `docker compose down -v` (deletes all memories), then `up -d` again.
- Put TLS in front for a server (ALB, Caddy, nginx). Tokens are bearer secrets.
- Sign-up is open by default: anyone can create an account at `/signup` on the dashboard. They
  get their own workspace, where they create projects and invite people. Set `XGMEM_SMTP_URL`
  (and `XGMEM_MAIL_FROM`) so sign-up and password-reset emails are actually sent. Without it, the email is
  printed in `docker compose logs server`. `XGMEM_ALLOW_SIGNUP=false` makes the server invite-only.
- Managed Postgres instead (RDS etc.): run the SQL in `db/init.sh` as a superuser, then run only
  the `server` image with `DATABASE_URL`. The app role must not be superuser or have `BYPASSRLS`;
  the server refuses to start if it is.

Tests use the separate `xgmem_test` database in the same container:

```sh
DATABASE_URL=postgres://xgmem:xgmem@localhost:5434/xgmem_test npm test
```

## API

Three bearer credentials, all random and stored only as SHA-256: **API tokens** (`xgm_…`, for
agents, no expiry), **sessions** (`xgs_…`, dashboard login, 7 days) and **invites** (`xgi_…`,
one-time set-password link, 7 days; never accepted as an API credential), plus **OAuth** tokens
for apps that sign in instead (`xgo_…` access, 1 hour, accepted only on `/mcp`; `xgr_…` refresh,
30 days, rotated on every use).

Without a credential:

| Route                                                      |                                                                                                                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/auth/login` `{email, password, organizationId?}` | session; 10 failures per email lock it for 15 min                                                                                                                                                                       |
| `GET /v1/auth/options`                                     | `{signup}`: whether self-service sign-up is on                                                                                                                                                                          |
| `POST /v1/auth/signup` `{email, name?, workspace?}`        | `202`; emails a one-time link (an invite into a new workspace of their own) to confirm and set a password. A taken email gets a password-reset email instead, with the same answer. Off with `XGMEM_ALLOW_SIGNUP=false` |
| `POST /v1/auth/forgot` `{email}`                           | `202`; emails a one-time link to set a new password (also resends a lost invite). Same answer for unknown emails; works with sign-up off. Sign-up and forgot share a limit of 3 emails per address per 15 min           |
| `GET /v1/auth/invite/:token`                               | who an invite is for                                                                                                                                                                                                    |
| `POST /v1/auth/invite` `{token, password, name?}`          | set password, end other sessions, get a session                                                                                                                                                                         |

With `Authorization: Bearer <token or session>`:

| Route                                                                                                    |                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `GET /v1/me`                                                                                             | caller and role                                                                                     |
| `POST /v1/auth/logout`, `POST /v1/auth/switch {organizationId}`, `PUT /v1/auth/password {current, next}` | session                                                                                             |
| `GET/POST /v1/orgs`, `PATCH /v1/org {name}`, `DELETE /v1/org {confirm}`                                  | list/create orgs; rename (admin); delete (owner, repeat the name)                                   |
| `GET /v1/spaces`, `GET /v1/memories?space=&limit=&before=`                                               | readable spaces; browse one                                                                         |
| `POST /v1/memories`                                                                                      | `{title, content, kind?, scope?, project?, repo?, origin?}`                                         |
| `GET /v1/memories/search?q=&scope=&project=&repo=&limit=`                                                | hybrid search                                                                                       |
| `GET/PUT/DELETE /v1/memories/:id`                                                                        | read, new version, forget (also rejects a pending memory)                                           |
| `GET /v1/inbox`, `POST /v1/memories/:id/approve {title?, content?, kind?}`                               | extracted memories waiting for review; approve with edits                                           |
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
`DELETE /v1/oauth/apps/:clientId` (disconnect). Set `XGMEM_PUBLIC_URL` to this API's public address.

## Connect agents

**ChatGPT, grok.com, Claude.ai** (no token): add a custom connector / MCP server with the URL
`https://xgmem.example.com/mcp`, choose OAuth if asked, and sign in and approve on the dashboard.
They have no hooks: memory works through the tools.

**Claude Code**: the plugin in `plugins/xgmem`. **Codex, Cursor, Grok Build**: `node
plugins/xgmem/scripts/setup.mjs all` adds the MCP server and the hooks (see the plugin README).
MCP tools only, by hand:

Each developer gets a token (`POST /v1/tokens`) and keeps it in `XGMEM_TOKEN`.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.xgmem]
url = "https://xgmem.example.com/mcp"
bearer_token_env_var = "XGMEM_TOKEN"
```

Cursor (`~/.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "xgmem": {
      "url": "https://xgmem.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:XGMEM_TOKEN}" }
    }
  }
}
```

Claude Code:

```sh
claude mcp add --transport http xgmem https://xgmem.example.com/mcp --header "Authorization: Bearer $XGMEM_TOKEN"
```

## Automatic capture

Off until `OPENROUTER_API_KEY` is set in `.env` (the key lives only there). Agent hooks send each
turn to `POST /v1/capture`; secrets and `<private>…</private>` blocks are redacted before
anything is stored. A session is processed when the hook sends `end: true` or after
`XGMEM_CAPTURE_IDLE_MINUTES` (30) without new turns: the worker sends the transcript to
`XGMEM_EXTRACT_MODEL` on OpenRouter, saves what it extracts as **pending** memories (personal, or
the project when the repo is linked; never org-wide), skips near-duplicates, and deletes the
transcript. Pending memories are not searchable until approved in the dashboard inbox. With
`XGMEM_AUTO_APPROVE_CONFIDENCE` set (e.g. 0.85), memories the model rates at least that confident are
saved as active straight away; the rest still wait in the inbox. Admins can
turn capture off per project. Explicit saves over MCP never depend on any of this.

Free OpenRouter models may log prompts; pick a model whose data policy fits code you send.

## Claude Code plugin

`plugins/xgmem` adds the MCP tools and four hooks: session start loads context for the repo,
each prompt adds matching memories, each finished turn is sent to capture (async), session end
closes it. Hooks fail open: a slow or down server never blocks Claude Code.

```sh
claude plugin marketplace add meetdhanani17/xgmem --sparse .claude-plugin plugins   # or a local checkout path
claude plugin install xgmem@xgmem --config server_url=https://xgmem.example.com --config api_token=<token>
```

## Load test

`bench/load.cjs` times the embedder and the main routes against a running server, and probes
`/health` during each phase to show event-loop stalls. Run it against the test database (commands at
the top of the file; `BENCH_SCALE=0.2` for a quick run). It never calls the LLM.

## Not in v1 (add when needed)

Promotion workflow (project → org) ·
graph relationships · SSO/OIDC · separate search engines
(Qdrant/OpenSearch/Neo4j) — only if an evaluation set shows Postgres falls short.
