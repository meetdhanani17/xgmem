# xgmem for coding agents

Shared memory for Claude Code, Codex, Cursor and Grok Build. In Claude Code: MCP tools (`search_memory`, `save_memory`, …), a command, and hooks.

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

## Work without a git repo

For a folder that isn't a git repo (a video, design or writing project), put the xgmem project name
in a file called `.xgmem-project` in that folder. The hooks then load that project's memory, and
the agent passes it as `project`. An agent can create the project itself with the `create_project`
tool (org owners/admins).

## Codex, Cursor, Grok Build

One command per machine adds the MCP server and the hooks at user level (all projects). Needs Node 18+.

```sh
git clone https://github.com/meetdhanani17/xgmem && cd xgmem/plugins/xgmem
XGMEM_TOKEN=xgm_… node scripts/setup.mjs all      # or: codex | cursor
```

It checks the token, stores it in `~/.xgmem/agent.json` (mode 600), copies the hook to
`~/.xgmem/hook.mjs`, and merges xgmem's entries into the files below. Your other servers and hooks
are kept, a `.bak` of each changed file is written, and running it again replaces xgmem's entries.
`--server URL` points at your own server; `--uninstall` removes everything it added.

| Agent | MCP server | Hooks | After setup |
|---|---|---|---|
| Codex (CLI, IDE, app) | `~/.codex/config.toml` | `~/.codex/hooks.json`: SessionStart, UserPromptSubmit, Stop (async), SessionEnd | run `codex`, approve the xgmem hooks in `/hooks` |
| Cursor, Grok Build agents window | `~/.cursor/mcp.json` | `~/.cursor/hooks.json`: sessionStart, beforeSubmitPrompt, afterAgentResponse, sessionEnd | restart / reload window |
| Grok Build terminal (`grok`) | `grok mcp add xgmem --url https://api.xgmem.meetdhanani.com/mcp` with the `Authorization: Bearer …` header, or a project `.cursor/mcp.json` | not set up yet | |

What each agent gets:

| | Claude Code | Codex | Cursor / Grok Build |
|---|---|---|---|
| Memory tools (search, save, create_project, …) | ✅ | ✅ | ✅ |
| Memory loaded at session start | ✅ | ✅ | ✅ |
| Memory matching each prompt | ✅ | ✅ | ❌ Cursor hooks can't add context per prompt; the agent searches with the tools |
| Turns captured for automatic extraction | ✅ full turn | ✅ final answer | ✅ each response |

**ChatGPT, grok.com, Claude.ai:** add a custom connector (MCP server) with the URL
`https://api.xgmem.meetdhanani.com/mcp` and sign in when asked; you approve the app on the
dashboard and can disconnect it on the API tokens page. These apps have no hooks, so memory works
through the tools only.

Test a hook by hand:

```sh
echo '{"session_id":"t1","cwd":"."}' | XGMEM_URL=http://localhost:3000 XGMEM_TOKEN=xgm_… node scripts/hook.mjs start
echo '{"conversation_id":"t1","workspace_roots":["."]}' | XGMEM_TOKEN=xgm_… node scripts/hook.mjs --agent cursor start
```
