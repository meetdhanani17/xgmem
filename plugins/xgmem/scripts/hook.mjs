#!/usr/bin/env node
// xgmem hook for Claude Code. Usage: node hook.mjs start|prompt|stop|end  (hook input JSON on stdin)
// Never blocks the session: any failure exits 0 silently.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const URL_ = (process.env.CLAUDE_PLUGIN_OPTION_SERVER_URL || process.env.XGMEM_URL || "https://api.xgmem.meetdhanani.com").replace(/\/+$/, "");
const TOKEN = process.env.CLAUDE_PLUGIN_OPTION_API_TOKEN || process.env.XGMEM_TOKEN || "";
const DATA = join(process.env.CLAUDE_PLUGIN_DATA || join(tmpdir(), "xgmem-plugin"), "turns");

function repoOf(cwd) {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], { cwd, timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim() || undefined;
  } catch {
    return undefined;
  }
}

async function api(path, init = {}, ms = 4000) {
  const res = await fetch(URL_ + path, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-xgmem-agent": "claude-code" },
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

/** <private>…</private> never leaves this machine (the server strips it too). */
const stripPrivate = (t) => t.replace(/<private>[\s\S]*?(?:<\/private>|$)/gi, "[private]");

async function context(params) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  const r = await api(`/v1/context?${q}`);
  if (r.count) process.stdout.write(r.text + "\n");
}

/** SessionStart: tell Claude the repo (so it needn't run git before every memory call) plus recent memory.
 * A rejected token is reported to the user once per session; an unreachable server stays silent. */
async function start(input) {
  const repo = repoOf(input.cwd);
  let r;
  try {
    r = await api(`/v1/context?${new URLSearchParams(repo ? { repo } : {})}`);
  } catch (e) {
    if (e.message === "401")
      process.stdout.write(JSON.stringify({ systemMessage: "xgmem: the API token was rejected. Create a new one on the dashboard's Tokens page and update it in the xgmem plugin's settings (/plugin)." }));
    return;
  }
  const lines = [];
  if (repo) lines.push(`xgmem: this repository is ${repo}. Pass it as \`repo\` to search_memory and save_memory.`);
  if (r.count) lines.push(r.text);
  if (lines.length) process.stdout.write(lines.join("\n") + "\n");
}

const capture = (input, content, end, ms = 10000) =>
  api("/v1/capture", {
    method: "POST",
    body: JSON.stringify({ sessionId: input.session_id, agent: "claude-code", repo: repoOf(input.cwd), content: stripPrivate(content), end }),
  }, ms);

/** Every assistant text block since the user's last prompt. `last_assistant_message` alone is only
 * the final block, which after tool calls is often a one-line wrap-up. Falls back to it when the
 * transcript can't be read. ponytail: reads the last 2 MB of the transcript; a longer turn loses its start. */
function turnAnswer(transcriptPath, last) {
  const texts = [];
  try {
    const buf = readFileSync(transcriptPath);
    const lines = buf.subarray(Math.max(0, buf.length - 2_000_000)).toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      let o;
      try { o = JSON.parse(lines[i]); } catch { continue; }
      if (o.isSidechain || o.isMeta) continue;
      const c = o.message?.content;
      if (o.type === "user" && (typeof c === "string" || (Array.isArray(c) && !c.some((b) => b.type === "tool_result")))) break;
      if (o.type === "assistant" && Array.isArray(c)) for (const b of [...c].reverse()) if (b.type === "text" && b.text.trim()) texts.unshift(b.text.trim());
    }
  } catch {}
  // Async Stop may run before the final block is written to the transcript.
  if (last.trim() && !texts.some((t) => t.includes(last.trim()))) texts.push(last.trim());
  return texts.join("\n\n").slice(0, 100_000);
}

const promptFile = (id) => join(DATA, `${String(id).replace(/[^\w-]/g, "_")}.txt`);

async function run(event, input) {
  if (!URL_ || !TOKEN || !input.session_id) return;
  const file = promptFile(input.session_id);
  if (event === "start") return start(input);
  if (event === "prompt") {
    mkdirSync(DATA, { recursive: true });
    writeFileSync(file, input.prompt ?? "");
    // Only search for prompts with something to search for.
    if ((input.prompt ?? "").trim().length >= 12) return context({ repo: repoOf(input.cwd), q: stripPrivate(input.prompt).slice(0, 500), limit: "5" });
    return;
  }
  if (event === "stop") {
    let prompt = "";
    try { prompt = readFileSync(file, "utf8"); } catch {}
    const answer = turnAnswer(input.transcript_path, input.last_assistant_message ?? "");
    if (!prompt.trim() && !answer.trim()) return;
    await capture(input, `USER: ${prompt}\n\nASSISTANT: ${answer}`, false);
    rmSync(file, { force: true });
    return;
  }
  if (event === "end") {
    rmSync(file, { force: true });
    return capture(input, "", true, 4000); // the SessionEnd hook is killed after 5 s
  }
}

{
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (raw += d));
  process.stdin.on("end", async () => {
    try {
      await run(process.argv[2], JSON.parse(raw || "{}"));
    } catch {}
    process.exit(0);
  });
}
