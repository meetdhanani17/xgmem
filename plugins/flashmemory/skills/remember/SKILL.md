---
name: remember
description: Save what was just learned in this conversation to FlashMemory memory. Use when the user runs /flashmemory:remember or asks to remember, note or save something for later sessions or teammates.
argument-hint: "[what to remember, or nothing to pick from the conversation]"
---

Save one or more memories to FlashMemory with the `save_memory` tool from the FlashMemory MCP server.

What to save: $ARGUMENTS

1. **Pick the content.**
   - If the user said what to remember above, save that. It is a direct statement, so set `origin` to `USER_ASSERTED`.
   - If nothing is given, choose the most useful non-obvious things learned in this conversation: decisions and why, gotchas, conventions, where things live, how a flow works. Skip anything obvious from reading a single file, and anything that only matters to this conversation. Set `origin` to `REPOSITORY_VERIFIED` when you checked it against the code, else `AGENT_INFERRED`.
   - Save at most 3 memories, one topic each.

2. **Check for duplicates.** Call `search_memory` with a short query about each topic. If a memory already covers it, call `update_memory` with that id instead of saving a new one. (`save_memory` also updates a memory that says the same; its `action` tells you what happened.)

3. **Write each memory.**
   - `title`: short and specific, e.g. "Capture hook strips <private> before sending".
   - `content`: concrete facts: file paths, function names, values, and the reason behind a decision. It must make sense to someone who never saw this conversation.
   - `kind`: `decision`, `convention`, `gotcha`, `preference`, `fact` or `note`.
   - `repo`: the repository URL from the FlashMemory session context, or the output of `git remote get-url origin`. Leave it out when not in a git repository; the memory then goes to the personal space.
   - Use `scope: "personal"` for the user's own preferences that are not about this project.

4. **Never save** secrets, tokens, passwords, keys, personal data about other people, or anything the user marked `<private>`.

5. **Report** in one line per memory: its title and whether it was saved or updated. If the FlashMemory tools are not available, say the FlashMemory MCP server is not connected (check `/mcp`) and show what would have been saved.
