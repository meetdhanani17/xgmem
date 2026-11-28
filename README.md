[![MseeP.ai Security Assessment Badge](https://mseep.net/pr/meetdhanani17-xgmem-badge.png)](https://mseep.ai/app/meetdhanani17-xgmem)

# xgmem

Long-term memory for coding agents. Claude Code, Cursor and any other MCP client share one local store, so what one agent learns about a project, the next one recalls instead of re-reading the code.

- **Free-text memories.** No schemas; notes of any length.
- **Hybrid search, small results.** Local embeddings (`bge-small-en-v1.5` via [fastembed](https://github.com/qdrant-labs/fastembed-js)) plus SQLite FTS5 keywords. Only the best matches come back in full, so recall stays cheap.
- **Stays in sync.** Memories fingerprint the files they describe; `stale` and `recall` flag the ones whose code changed.
- **Follows the repo.** Git projects are identified by their first commit, so memories survive moves, renames and re-clones.
- **Local only.** One SQLite file, no API keys. Nothing leaves the machine.

## Quick setup (Claude Code)

Open Claude Code in your project and paste this. It installs the server, wires up `CLAUDE.md` and saves the first memories. It's safe to paste again, because steps that are already done get skipped.

```md
Set up xgmem (long-term memory MCP server) for this project. Skip any step that's already done, and don't ask me questions unless a step fails.

1. Check `node --version` is 22.13 or newer. If not, stop and tell me.
2. If `claude mcp list` doesn't show xgmem, run: claude mcp add xgmem --scope user -- npx -y xgmem@latest
3. Add the text between BEGIN and END to CLAUDE.md at the repo root (create the file if missing, don't add it twice).
4. Add `xgmem.md` to .gitignore.
5. If the xgmem tools (recall, remember) aren't available in this session yet, tell me to restart Claude Code and paste this prompt again, then stop.
6. Otherwise, explore the repo and save 10-15 memories with `remember` (projectPath = repo root) covering architecture, main flows, config and gotchas. List the files each one describes in `files`.
7. Finish with one line: what you set up and how many memories you saved.

BEGIN
@xgmem.md

## Memory (xgmem)

Before reading code to answer a question or start a task:
1. Look at the titles in xgmem.md, then call xgmem `recall` with a short query and `projectPath` set to this repo's root.
2. If the results answer it, use them and don't re-read those files. Weaker matches come back as one-liners; call `recall` with their `ids` only if you need them. If a result is marked STALE, re-read only the files it lists.
3. If nothing relevant comes back, or it's not enough, explore the code as usual.

After learning something non-obvious (architecture, data flow, decisions and why, gotchas, where things live, conventions):
- Call `remember` with a short title, specific facts (file paths, function names, values) and `files` = the files it describes. Same title replaces the old memory.
- Skip anything obvious from a single file, and never store secrets.

After changing code: call `stale` and re-save every memory it lists (same title), or `forget` it if it no longer applies.
END
```

## Manual setup

**1. Install Node.js 22.13+.** The first run downloads the embedding model (~65MB) into `~/.xgmem/models`.

**2. Add the MCP server.**

Claude Code:

```sh
claude mcp add xgmem --scope user -- npx -y xgmem@latest
```

Cursor (`~/.cursor/mcp.json`) and other MCP clients:

```json
{
  "mcpServers": {
    "xgmem": { "command": "npx", "args": ["-y", "xgmem@latest"] }
  }
}
```

**3. Check it's connected.** In Claude Code run `/mcp`; `xgmem` should be listed as connected.

**4. Add the memory rules.** Copy the text between `BEGIN` and `END` in the Quick setup prompt into your project's `CLAUDE.md` (Cursor: `.cursor/rules`, others: `AGENTS.md`). That text makes the agent recall first, read code only when memory falls short, and save what it learns.

**5. Ignore the index.** Add `xgmem.md` to `.gitignore`. It's created on the first `remember`, and its ids only make sense on your machine.

**6. Save the first memories.** Ask once: *"Explore this repo and save 10–15 xgmem memories covering architecture, main flows, config and gotchas."* Later sessions recall instead of re-exploring.

## Tools

| Tool | Arguments | What it does |
|------|-----------|--------------|
| `remember` | `title`, `content`, `projectPath?`, `tags?`, `files?` | Saves a memory; same title in the same project replaces it. No `projectPath` = global. |
| `recall` | `query`, `projectPath?`, `limit?` (default 5), or `ids` | Hybrid search over that project plus global memories (no `projectPath` = everything). The best matches come back in full, weaker ones as one-liners. `ids` returns specific memories in full. |
| `stale` | `projectPath` | Lists memories whose `files` changed since they were saved. |
| `forget` | `id` | Deletes a memory (ids are in `xgmem.md` and `recall` results). |

**How projects are matched:** `projectPath` can be any folder inside the project (the git root is used). Git repos are keyed by their first commit; folders outside git by path. Recalling from a folder outside any repo (e.g. a parent of several repos) also searches the projects below it.

## Where memories live

Everything is in one SQLite file, `~/.xgmem/xgmem.db` (table `memories`). Browse it with [DB Browser for SQLite](https://sqlitebrowser.org/), or print it:

```sh
node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(require('os').homedir()+'/.xgmem/xgmem.db',{readOnly:true});for(const m of db.prepare('SELECT id,root,title,content FROM memories').all())console.log('#'+m.id,m.title,'('+(m.root||'global')+')\n'+m.content+'\n')"
```

| Variable | Default | Purpose |
|----------|---------|---------|
| `XGMEM_HOME` | `~/.xgmem` | Database and global `xgmem.md` |
| `XGMEM_MODEL_DIR` | `~/.xgmem/models` | Embedding model cache |

## Development

```sh
npm install
npm test   # builds, then runs an end-to-end check against the real server
```

Docker: `docker build -t xgmem . && docker run -i -v ~/.xgmem:/data xgmem`. The container can only write `xgmem.md` for mounted project paths, so `npx` fits per-project memory better.

## License

MIT
