# Deploy FlashMemory

| Address | Service | Runs on |
|---|---|---|
| `https://api.xgmem.meetdhanani.com` | API + MCP at `/mcp` (`../server`) | your server: Docker Compose (Postgres + pgvector, FalkorDB, server) behind your nginx |
| `https://app.xgmem.meetdhanani.com` | dashboard (`../web`) | Vercel |

## API server

1. Ubuntu VPS, 2 vCPU / 4 GB RAM or more (the knowledge graph's FalkorDB needs memory too), with Docker
   and nginx. Add 2 GB swap for the image build.
2. DNS: A record `api.flashmemory` under `meetdhanani.com` → the VPS IP.
3. Code and settings:

   ```sh
   git clone https://github.com/meetdhanani17/xgmem.git && cd flashmemory/deploy
   cp .env.example .env && nano .env   # passwords (also FLASHMEMORY_FALKORDB_PASSWORD), admin email, SMTP, OpenRouter key
   # The knowledge engine (compiled Rust, from github.com/xgmemai/memory-extract-engine): its Linux build
   # goes in ../server/engine before the image build. Docker runs the script.
   docker run --rm -v "$PWD/../server:/s" -w /s node:24-slim node scripts/fetch-engine.mjs v0.2.0
   docker compose up -d --build
   docker compose logs server          # first boot prints your admin invite link
   curl http://127.0.0.1:3000/health   # {"ok":true}
   ```

   The server listens on `127.0.0.1:3000` only (`FLASHMEMORY_PORT` in `.env`), never on a public port.

4. nginx and HTTPS:

   ```sh
   sudo cp nginx.conf /etc/nginx/sites-available/flashmemory-api
   sudo ln -s /etc/nginx/sites-available/flashmemory-api /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d api.xgmem.meetdhanani.com
   ```

   Keep `proxy_buffering off` and the long timeouts: MCP responses can be streamed.

5. Check: `curl https://api.xgmem.meetdhanani.com/health` returns `{"ok":true}`, and
   `docker compose logs server | grep -i knowledge` shows no "knowledge engine" error (the graph is on).

6. Memories saved before the knowledge graph was on are added by the daily check
   (`FLASHMEMORY_GRAPH_SYNC_HOURS`, first run 5 minutes after start, up to `FLASHMEMORY_GRAPH_SYNC_MAX` per run, every
   user and workspace). To run it now instead of waiting:

   ```sh
   docker compose exec server node dist/graph-sync.js
   ```

   It only queues the work; the server then processes it at `FLASHMEMORY_EXTRACT_PER_MINUTE` LLM calls a minute.
   The Knowledge page shows when the last check ran and what it found.

## Dashboard (Vercel)

1. Vercel → **Add New → Project** → import `meetdhanani17/xgmem`. Set **Root Directory** to `web`
   (framework: Next.js, detected).
2. Environment variables (Production):

   | Name | Value |
   |---|---|
   | `FLASHMEMORY_API_URL` | `https://api.xgmem.meetdhanani.com` |
   | `FLASHMEMORY_PUBLIC_API_URL` | `https://api.xgmem.meetdhanani.com` |
   | `FLASHMEMORY_WEB_URL` | `https://app.xgmem.meetdhanani.com` |
   | `FLASHMEMORY_UPLOAD_MAX_MB` | optional; largest document upload in MB (default 4: Vercel refuses request bodies over 4.5 MB) |

3. Deploy, then **Settings → Domains** → add `app.xgmem.meetdhanani.com`. Add the DNS record Vercel shows
   (a CNAME `app.flashmemory` → `cname.vercel-dns.com`, or the value it gives you).
4. Open the invite link from the server log; it points at the dashboard. Set your password, then create an
   API token on **Tokens**.

## Update

- API: `git pull && docker compose up -d --build` in `deploy/`. Migrations run at start. For a new engine
  release, run the `fetch-engine` line above with its tag before the build.
- Dashboard: Vercel redeploys on every push to `main`.

## Renamed from xgmem to FlashMemory

Nothing has to change on a running deployment; `git pull && docker compose up -d --build` is enough.

- **Settings:** `FLASHMEMORY_*` in `.env` and on Vercel. Every old `XGMEM_*` name still works, so an existing `.env` keeps running; rename them whenever convenient.
- **Kept under the old name, so no data moves:** the database and its user (`xgmem`), the Docker Compose project (`name: xgmem`, which the data volumes `xgmem_pgdata` and `xgmem_falkordata` are named after), the graph names in FalkorDB, the GitHub repository and the domains.
- **Knowledge engine:** its files are now `flashmemory-engine.*.node`; an installed `xgmem-engine.*.node` is still loaded when there is no new one.
- **Tokens:** new ones start with `fmm_` (OAuth: `fmo_`, `fmr_`). Tokens issued as `xgm_…` keep working.
- **Dashboard sign-in:** the session cookie is now `flashmemory_session`. The old `xgmem_session` is still accepted until the next sign-in, so nobody is signed out.
- **Agents:** the MCP server is named `flashmemory` and plugins send `x-flashmemory-agent`. Connections set up under the old name keep working.
- **Claude Code plugin:** now `flashmemory@flashmemory`. An installed `xgmem` plugin keeps working but stops getting updates; to switch: `/plugin uninstall xgmem@xgmem`, `/plugin marketplace remove xgmem`, then `/plugin marketplace add meetdhanani17/xgmem` and `/plugin install flashmemory@flashmemory`.
- **Codex / Cursor:** running the setup script again replaces the old `xgmem` entries with `flashmemory` ones; it now keeps its files in `~/.flashmemory` (an existing `~/.xgmem/agent.json` is still read).
- **npm (local memory tool):** the package is now `flashmemory`, with an `xgmem` command alias. It keeps using an existing `~/.xgmem` folder, `xgmem.db` and per-project `xgmem.md`, so no memories are lost.

## Backups

All data is in the `xgmem_pgdata` volume (the knowledge graph in `xgmem_falkordata` can be rebuilt from it). Dump it regularly:

```sh
docker compose exec -T db pg_dump -U postgres FlashMemory | gzip > flashmemory-$(date +%F).sql.gz
```

`docker compose down -v` deletes every memory.
