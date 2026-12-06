# Deploy xgmem (one server)

Runs Postgres + pgvector, the API/MCP server, the dashboard, and Caddy (automatic HTTPS) on one machine.

| Address | Service |
|---|---|
| `https://app.xgmem.meetdhanani.com` | dashboard (`../web`) |
| `https://api.xgmem.meetdhanani.com` | API + MCP at `/mcp` (`../server`) |

## Steps

1. **Server**: Ubuntu VPS, 2 vCPU / 4 GB RAM or more. Install Docker; open ports 80 and 443.
2. **DNS**: add A records `app.xgmem` and `api.xgmem` under `meetdhanani.com`, pointing at the VPS IP
   (if the DNS is on Cloudflare, use "DNS only" so Caddy can get certificates).
3. **Code and settings**:

   ```sh
   git clone https://github.com/meetdhanani17/xgmem.git && cd xgmem/deploy
   cp .env.example .env && nano .env   # passwords, admin email, SMTP, OpenRouter key
   docker compose up -d --build
   docker compose logs -f server       # first boot prints your admin invite link, once
   ```

4. Open the invite link, set your password, then create an API token on the **Tokens** page.
5. Check: `curl https://api.xgmem.meetdhanani.com/health` returns `{"ok":true}`.

## Update

```sh
git pull && docker compose up -d --build
```

## Backups

All data is in the `xgmem_pgdata` volume. Dump it regularly:

```sh
docker compose exec -T db pg_dump -U postgres xgmem | gzip > xgmem-$(date +%F).sql.gz
```

`docker compose down -v` deletes every memory.
