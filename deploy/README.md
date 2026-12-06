# Deploy xgmem

| Address | Service | Runs on |
|---|---|---|
| `https://api.xgmem.meetdhanani.com` | API + MCP at `/mcp` (`../server`) | your server: Docker Compose (Postgres + pgvector, server) behind your nginx |
| `https://app.xgmem.meetdhanani.com` | dashboard (`../web`) | Vercel |

## API server

1. Ubuntu VPS, 2 vCPU / 2 GB RAM or more, with Docker and nginx. On 2 GB, add 2 GB swap for the image build.
2. DNS: A record `api.xgmem` under `meetdhanani.com` → the VPS IP.
3. Code and settings:

   ```sh
   git clone https://github.com/meetdhanani17/xgmem.git && cd xgmem/deploy
   cp .env.example .env && nano .env   # passwords, admin email, SMTP, OpenRouter key
   docker compose up -d --build
   docker compose logs server          # first boot prints your admin invite link
   curl http://127.0.0.1:3000/health   # {"ok":true}
   ```

   The server listens on `127.0.0.1:3000` only (`XGMEM_PORT` in `.env`), never on a public port.

4. nginx and HTTPS:

   ```sh
   sudo cp nginx.conf /etc/nginx/sites-available/xgmem-api
   sudo ln -s /etc/nginx/sites-available/xgmem-api /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d api.xgmem.meetdhanani.com
   ```

   Keep `proxy_buffering off` and the long timeouts: MCP responses can be streamed.

5. Check: `curl https://api.xgmem.meetdhanani.com/health` returns `{"ok":true}`.

## Dashboard (Vercel)

1. Vercel → **Add New → Project** → import `meetdhanani17/xgmem`. Set **Root Directory** to `web`
   (framework: Next.js, detected).
2. Environment variables (Production):

   | Name | Value |
   |---|---|
   | `XGMEM_API_URL` | `https://api.xgmem.meetdhanani.com` |
   | `XGMEM_PUBLIC_API_URL` | `https://api.xgmem.meetdhanani.com` |
   | `XGMEM_WEB_URL` | `https://app.xgmem.meetdhanani.com` |

3. Deploy, then **Settings → Domains** → add `app.xgmem.meetdhanani.com`. Add the DNS record Vercel shows
   (a CNAME `app.xgmem` → `cname.vercel-dns.com`, or the value it gives you).
4. Open the invite link from the server log; it points at the dashboard. Set your password, then create an
   API token on **Tokens**.

## Update

- API: `git pull && docker compose up -d --build` in `deploy/`.
- Dashboard: Vercel redeploys on every push to `main`.

## Backups

All data is in the `xgmem_pgdata` volume. Dump it regularly:

```sh
docker compose exec -T db pg_dump -U postgres xgmem | gzip > xgmem-$(date +%F).sql.gz
```

`docker compose down -v` deletes every memory.
