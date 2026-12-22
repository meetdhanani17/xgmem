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
