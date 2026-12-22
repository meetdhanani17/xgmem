# FlashMemory

Long-term memory for coding agents. Claude Code, Codex, Cursor and any other MCP client share one local store, so what one agent learns about a project, the next one recalls instead of re-reading the code.

- **Free-text memories.** No schemas; notes of any length.
- **Hybrid search, small results.** Local embeddings (`bge-small-en-v1.5` on [ONNX Runtime](https://onnxruntime.ai/)) plus SQLite FTS5 keywords. Only the best matches come back in full, so recall stays cheap.
- **Stays in sync.** Memories fingerprint the files they describe; `stale` and `recall` flag the ones whose code changed.
- **Follows the repo.** Git projects are identified by their first commit, so memories survive moves, renames and re-clones.
- **Local only.** One SQLite file, no API keys. Nothing leaves the machine.

## Quick setup (Claude Code, Codex, Cursor)

Open your agent (Claude Code, Codex or Cursor's agent) in the project and paste this. It installs the server, adds the memory rules and saves the first memories. You only need to paste it once: if your tool needs a restart to load the server, the next session saves the first memories by itself. It's also safe to paste again, because steps that are already done get skipped.

```md
Set up FlashMemory (long-term memory MCP server) for this project. Skip any step that's already done, and don't ask me questions unless a step fails.

1. Run `ONNXRUNTIME_NODE_INSTALL_CUDA=skip npx -y flashmemory@latest --check` (on native Windows, run `npx -y flashmemory@latest --check`). It installs FlashMemory and downloads the embedding model (~65MB, so allow a few minutes). If `npx` isn't found or `node --version` is older than 18, tell me to install Node.js 18 or newer and stop. If the output doesn't end with `FlashMemory ok`, show me the output and stop.
2. Add the FlashMemory MCP server for the tool you are running in, if it isn't there yet:
   - Claude Code: claude mcp add flashmemory --scope user -e ONNXRUNTIME_NODE_INSTALL_CUDA=skip -- npx -y flashmemory@latest (on native Windows, end with `-- cmd /c npx -y flashmemory@latest`). If `claude` isn't on PATH, which is the case when Claude Code runs only as an editor extension, use the `claude` binary inside the extension folder, e.g. ~/.vscode/extensions/anthropic.claude-code-*/resources/native-binary/claude (Cursor: ~/.cursor/extensions/...).
   - Codex: codex mcp add flashmemory --env ONNXRUNTIME_NODE_INSTALL_CUDA=skip -- npx -y flashmemory@latest
   - Cursor: add "flashmemory": { "command": "npx", "args": ["-y", "flashmemory@latest"], "env": { "ONNXRUNTIME_NODE_INSTALL_CUDA": "skip" } } under "mcpServers" in ~/.cursor/mcp.json (merge, keep existing servers)
3. Add the text between BEGIN and END to the rules file for your tool (create it if missing; if an older FlashMemory section is there, replace it instead of adding a second one):
   - Claude Code: CLAUDE.md at the repo root
   - Codex: AGENTS.md at the repo root, without the `@flashmemory.md` line
   - Cursor: .cursor/rules/flashmemory.mdc, starting with the frontmatter `---` / `alwaysApply: true` / `---`, without the `@flashmemory.md` line
4. Add `flashmemory.md` to .gitignore.
5. If the FlashMemory tools (recall, remember) aren't available in this session yet, which is normal right after step 2, tell me to restart (Claude Code: quit and reopen it, or the editor it runs in; Codex: restart it; Cursor: enable FlashMemory in Settings → MCP). Tell me there's no need to paste this prompt again, because the rules from step 3 make the next session save the first memories by itself. Then stop.
6. Otherwise, explore the repo and save 10-15 memories with `remember` (projectPath = repo root) covering architecture, main flows, config and gotchas. List the files each one describes in `files`.
7. Finish with one line: what you set up and how many memories you saved.

BEGIN
@flashmemory.md

## Memory (FlashMemory)

If flashmemory.md doesn't exist at the repo root yet, FlashMemory has no memories for this project. Before your first task, explore the repo and save 10-15 memories with `remember` (projectPath = repo root) covering architecture, main flows, config and gotchas, with `files` = the files each one describes. If the FlashMemory tools aren't available, skip this and tell me.

Before reading code to answer a question or start a task:

1. Look at the titles in flashmemory.md, then call FlashMemory `recall` with a short query and `projectPath` set to this repo's root.
2. If the results answer it, use them and don't re-read those files. Weaker matches come back as one-liners; call `recall` with their `ids` only if you need them. If a result is marked STALE, re-read only the files it lists.
3. If nothing relevant comes back, or it's not enough, explore the code as usual.

After learning something non-obvious (architecture, data flow, decisions and why, gotchas, where things live, conventions):

- Call `remember` with a short title, specific facts (file paths, function names, values) and `files` = the files it describes. Same title replaces the old memory.
- Skip anything obvious from a single file, and never store secrets.

After changing code: call `stale` and re-save every memory it lists (same title), or `forget` it if it no longer applies.
END
```

## Manual setup

**1. Install Node.js 18+.** Then run `npx -y flashmemory@latest --check` once. It downloads the embedding model (~65MB) into `~/.flashmemory/models`, so the first `remember` doesn't wait on it, and prints `FlashMemory ok`.

On Linux x64, set `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` wherever FlashMemory is installed (the `--check` command and the MCP configs below). Without it, the installer of `onnxruntime-node` tries to download GPU files from a GitHub release that no longer exists, and the install fails with `Failed to download the binaries: 404`. FlashMemory runs on the CPU, so it doesn't need them. The configs below set it on every platform, where it's harmless.

**2. Add the MCP server.**

**Claude Code**

```sh
claude mcp add flashmemory --scope user -e ONNXRUNTIME_NODE_INSTALL_CUDA=skip -- npx -y flashmemory@latest
```

On native Windows, end it with `-- cmd /c npx -y flashmemory@latest`.

**Codex** (CLI, IDE extension and app share `~/.codex/config.toml`)

```sh
codex mcp add flashmemory --env ONNXRUNTIME_NODE_INSTALL_CUDA=skip -- npx -y flashmemory@latest
```

or add it to `~/.codex/config.toml` yourself:

```toml
[mcp_servers.flashmemory]
command = "npx"
args = ["-y", "flashmemory@latest"]
env = { ONNXRUNTIME_NODE_INSTALL_CUDA = "skip" }
```

**Cursor** (`~/.cursor/mcp.json` for all projects, or `.cursor/mcp.json` for one)

```json
{
  "mcpServers": {
    "flashmemory": {
      "command": "npx",
      "args": ["-y", "flashmemory@latest"],
      "env": { "ONNXRUNTIME_NODE_INSTALL_CUDA": "skip" }
    }
  }
}
```

**Other tools** (Windsurf, Cline, VS Code, Gemini CLI, ...): any MCP client works. Use the Cursor JSON or the Codex TOML above, whichever format your tool expects, in the config file its MCP docs name. The server is always `npx -y flashmemory@latest` over stdio, with `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` in its environment.

**3. Check it's connected.** Claude Code: `/mcp`. Codex: `codex mcp list`. Cursor: Settings → MCP, then enable `flashmemory`. Other tools: their MCP or tools panel.

**4. Add the memory rules.** Copy the text between `BEGIN` and `END` in the Quick setup prompt into your tool's rules file. That text makes the agent recall first, read code only when memory falls short, and save what it learns.

| Tool        | Rules file                                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------------------------- |
| Claude Code | `CLAUDE.md` (keep the `@flashmemory.md` line, which loads the index)                                             |
| Codex       | `AGENTS.md` (drop the `@flashmemory.md` line)                                                                    |
| Cursor      | `.cursor/rules/flashmemory.mdc` with `alwaysApply: true` frontmatter, or `AGENTS.md` (drop the `@flashmemory.md` line) |
| Other tools | Their rules or instructions file, or `AGENTS.md`, which many tools read (drop the `@flashmemory.md` line)        |

**5. Ignore the index.** Add `flashmemory.md` to `.gitignore`. It's created on the first `remember`, and its ids only make sense on your machine.

**6. Save the first memories.** The rules do this on the first session where `flashmemory.md` is missing. To do it right away, ask: _"Explore this repo and save 10–15 FlashMemory memories covering architecture, main flows, config and gotchas."_ Later sessions recall instead of re-exploring.

## Tools

| Tool       | Arguments                                               | What it does                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remember` | `title`, `content`, `projectPath?`, `tags?`, `files?`   | Saves a memory; same title in the same project replaces it. No `projectPath` = global.                                                                                                        |
| `recall`   | `query`, `projectPath?`, `limit?` (default 5), or `ids` | Hybrid search over that project plus global memories (no `projectPath` = everything). The best matches come back in full, weaker ones as one-liners. `ids` returns specific memories in full. |
| `stale`    | `projectPath`                                           | Lists memories whose `files` changed since they were saved.                                                                                                                                   |
| `forget`   | `id`                                                    | Deletes a memory (ids are in `flashmemory.md` and `recall` results).                                                                                                                                |

**How projects are matched:** `projectPath` can be any folder inside the project (the git root is used). Git repos are keyed by their first commit; folders outside git by path. Recalling from a folder outside any repo (e.g. a parent of several repos) also searches the projects below it.

## Where memories live

Everything is in one SQLite file, `~/.flashmemory/flashmemory.db` (table `memories`). Browse it with [DB Browser for SQLite](https://sqlitebrowser.org/), or print it (Node 22.13+):

```sh
node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(require('os').homedir()+'/.flashmemory/flashmemory.db',{readOnly:true});for(const m of db.prepare('SELECT id,root,title,content FROM memories').all())console.log('#'+m.id,m.title,'('+(m.root||'global')+')\n'+m.content+'\n')"
```

| Variable          | Default           | Purpose                        |
| ----------------- | ----------------- | ------------------------------ |
| `FLASHMEMORY_HOME`      | `~/.flashmemory`        | Database and global `flashmemory.md` |
| `FLASHMEMORY_MODEL_DIR` | `~/.flashmemory/models` | Embedding model cache          |

## Development

```sh
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install   # the env var matters on Linux x64 (see Manual setup)
npm test   # builds, then runs an end-to-end check against the real server
```

CI runs `npm test` on Ubuntu, macOS and Windows with Node 18, 20, 22.13, 24 and the latest release.

**Try a local build in your agent** by pointing the MCP config at it instead of `npx`:

```sh
npm run build
claude mcp add flashmemory --scope user -- node /absolute/path/to/flashmemory/dist/index.js
```

Codex and Cursor use the same idea: `command` = `node`, `args` = the path to `dist/index.js`.

Docker: `docker build -t flashmemory . && docker run -i -v ~/.flashmemory:/data flashmemory`. The container can only write `flashmemory.md` for mounted project paths, so `npx` fits per-project memory better.

## Upgrading from 0.0.x

1.0 replaces the 0.0.x knowledge-graph tools (`create_entities`, `read_graph`, `search_nodes`, ...) with the four tools above. Old memories aren't migrated. The 0.0.x JSON files in `MEMORY_DIR_PATH` are left untouched, so you can keep or delete them.

## License

MIT
