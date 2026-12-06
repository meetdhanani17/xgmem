# xgmem plugin for Claude Code

Shared memory for Claude Code. MCP tools (`search_memory`, `save_memory`, …), a command, and hooks.

| Command | Does |
|---|---|
| `/xgmem:remember [text]` | saves `text` as a memory; with no text, saves the most useful things learned in the conversation (up to 3, updating duplicates) |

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

**Requirements:** the hooks run with `node` from your `PATH` (Node 18 or newer). Without it the MCP
tools still work, but memory isn't loaded at session start and turns aren't captured.

**Permissions:** Claude asks before its first use of each xgmem tool. Choose "don't ask again" for
`search_memory` and `save_memory` so recall and saving stay quiet.

**Privacy:** text inside `<private>…</private>` in a prompt is replaced with `[private]` before it
leaves your machine. Secrets the server recognises (keys, tokens, passwords) are redacted before
storage.

If the token is revoked or wrong, a notice appears at session start. Otherwise every hook fails
silently and never blocks Claude. Outside the plugin, `XGMEM_URL` / `XGMEM_TOKEN` work too.

Test a hook by hand:

```sh
echo '{"session_id":"t1","cwd":"."}' | XGMEM_URL=http://localhost:3000 XGMEM_TOKEN=xgm_… node scripts/hook.mjs start
```
