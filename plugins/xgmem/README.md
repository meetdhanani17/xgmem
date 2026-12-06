# xgmem plugin for Claude Code

Shared memory for Claude Code. MCP tools (`search_memory`, `save_memory`, …) plus hooks:

| Hook | Does |
|---|---|
| SessionStart | prints recent memory for the repo (`git remote get-url origin`) as context |
| UserPromptSubmit | adds memories matching the prompt; keeps the prompt for the turn |
| Stop (async) | sends the turn (prompt + last answer) to `POST /v1/capture` |
| SessionEnd | tells the server the session ended, so extraction runs now |

## Install

1. Sign up at <https://app.xgmem.meetdhanani.com> and create an API token on the **Tokens** page.
2. In Claude Code:

   ```
   /plugin marketplace add meetdhanani17/xgmem
   /plugin install xgmem@xgmem
   ```

3. Paste the token when asked. Leave the server URL as `https://api.xgmem.meetdhanani.com`
   unless you run your own server (see `server/` in this repo).
4. Restart Claude Code, then check `/mcp` shows `xgmem` connected.

Outside the plugin, `XGMEM_URL` / `XGMEM_TOKEN` work too. Every hook exits 0 on any error. Wrap
text in `<private>…</private>` to keep it out of capture.

Test a hook by hand:

```sh
echo '{"session_id":"t1","cwd":"."}' | XGMEM_URL=http://localhost:3000 XGMEM_TOKEN=xgm_… node scripts/hook.mjs start
```
