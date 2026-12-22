# flashmemory-web

The FlashMemory dashboard (Next.js). Deployed on its own (Vercel, Netlify, any Node host), separately from
the API server in `../server`, which runs in Docker.

- Sign in with email and password; new members and password resets use one-time invite links
- API tokens for agents, with ready-to-paste setup for Claude Code, Codex and Cursor
- Memories: browse by space, hybrid search, add, edit (new version), forget
- Projects: members, roles, linked git repositories, rename, delete
- Admin: members (invite, roles, reset, remove), audit log, organization settings
- Several organizations per user, with a switcher

## How it talks to the API

The browser never calls the API. Pages and server actions run on this app's server, which keeps the
session in an HttpOnly cookie and forwards it to `FLASHMEMORY_API_URL` as a bearer credential. So the API
needs no CORS, and agent tokens and sessions never reach page scripts (a new token is shown once,
right after it is created).

## Run

```sh
npm install
cp .env.example .env.local   # point FLASHMEMORY_API_URL at the server
npm run dev                  # http://localhost:3001
```

First sign-in: the server prints an invite link on its first boot (`docker compose logs server` in
`../server`). Set the server's `FLASHMEMORY_WEB_URL` to this app's address so that link points here.

## Deploy

Build with `npm run build`, run with `npm start`, or import the folder into Vercel. Set:

| Variable | |
|---|---|
| `FLASHMEMORY_API_URL` | where this app's server reaches the API, e.g. `https://flashmemory-api.example.com` |
| `FLASHMEMORY_PUBLIC_API_URL` | the API address agents use, if different (shown in setup snippets) |
| `FLASHMEMORY_WEB_URL` | this app's public address, for invite links |

Serve it over HTTPS: the session cookie is marked `Secure` in production.
