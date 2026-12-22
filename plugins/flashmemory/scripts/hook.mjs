#!/usr/bin/env node
// FlashMemory hook for coding agents: loads memory into the session and sends turns to the server for
// memory extraction. One script, three hook dialects:
//   Claude Code:          node hook.mjs start|prompt|stop|end
//   Codex:                node hook.mjs --agent codex start|prompt|stop|end
//   Cursor / Grok Build:  node hook.mjs --agent cursor start|prompt|response|end
// Hook input JSON comes on stdin. Never blocks the session: any failure exits 0 (Cursor gets "{}").
//
// Server and token, first found wins:
//   Claude Code plugin settings (CLAUDE_PLUGIN_OPTION_SERVER_URL / _API_TOKEN),
//   FLASHMEMORY_URL / FLASHMEMORY_TOKEN environment variables,
//   ~/.flashmemory/agent.json {"server_url", "api_token"} (written by setup.mjs; ~/.xgmem/agent.json from
//   before the rename to FlashMemory is still read).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const agentFlag = args.indexOf("--agent");
const AGENT = agentFlag >= 0 ? args.splice(agentFlag, 2)[1] : "claude-code";
const EVENT = args[0];

const saved = (() => {
  try {
    return JSON.parse(readFileSync(join(homedir(), ".flashmemory", "agent.json"), "utf8"));
  } catch {
    try {
      return JSON.parse(readFileSync(join(homedir(), ".xgmem", "agent.json"), "utf8"));
    } catch {
      return {};
    }
  }
})();
const URL_ = (process.env.CLAUDE_PLUGIN_OPTION_SERVER_URL || process.env.FLASHMEMORY_URL || process.env.XGMEM_URL || saved.server_url || "https://api.xgmem.meetdhanani.com").replace(/\/+$/, "");
const TOKEN = process.env.CLAUDE_PLUGIN_OPTION_API_TOKEN || process.env.FLASHMEMORY_TOKEN || process.env.XGMEM_TOKEN || saved.api_token || "";
const DATA = join(process.env.CLAUDE_PLUGIN_DATA || process.env.PLUGIN_DATA || join(tmpdir(), "flashmemory-plugin"), "turns");

function repoOf(cwd) {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], { cwd, timeout: 2000, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Project name for work outside git (e.g. a video project): a `.flashmemory-project` file in the folder
 * (or `.xgmem-project`, its name before the rename). */
function projectOf(cwd) {
  try {
    const file = [".flashmemory-project", ".xgmem-project"].map((f) => join(cwd, f)).find((f) => existsSync(f));
    return file ? readFileSync(file, "utf8").trim().split("\n")[0] || undefined : undefined;
  } catch {
    return undefined;
  }
}

async function api(path, init = {}, ms = 4000) {
  const res = await fetch(URL_ + path, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-flashmemory-agent": AGENT },
    signal: AbortSignal.timeout(ms),
  });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

/** <private>…</private> never leaves this machine (the server strips it too). */
const stripPrivate = (t) => t.replace(/<private>[\s\S]*?(?:<\/private>|$)/gi, "[private]");

// ---------- normalizing the dialects ----------

/** {sessionId, cwd, prompt, answer, transcript} from any agent's hook input. */
function normalize(input) {
  if (AGENT === "cursor") {
    return {
      sessionId: input.conversation_id || input.session_id,
      cwd: input.workspace_roots?.[0] || input.cwd || process.cwd(),
      prompt: input.prompt,
      answer: input.text,
    };
  }
  // Claude Code and Codex share field names.
  return { sessionId: input.session_id, cwd: input.cwd || process.cwd(), prompt: input.prompt, answer: input.last_assistant_message, transcript: input.transcript_path };
}

let out = ""; // Cursor reads JSON from stdout; the others read plain text as model context.
const addContext = (text) => (out += (out ? "\n" : "") + text);
function flush() {
  if (AGENT === "cursor") {
    // Only sessionStart's additional_context reaches the model; other events just need valid JSON.
    process.stdout.write(JSON.stringify(EVENT === "start" && out ? { additional_context: out } : EVENT === "prompt" ? { continue: true } : {}));
  } else if (out) {
    process.stdout.write(out + "\n");
  }
}

// ---------- events ----------

const where = (cwd) => {
  const repo = repoOf(cwd);
  return { repo, project: repo ? undefined : projectOf(cwd) };
};

async function context(params) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v));
  const r = await api(`/v1/context?${q}`);
  if (r.count) addContext(r.text);
}

/** Session start: tell the agent where it is (so it needn't run git before every memory call) plus
 * recent memory. A rejected token is reported once; an unreachable server stays silent. */
async function start(s) {
  const { repo, project } = where(s.cwd);
  let r;
  try {
    r = await api(`/v1/context?${new URLSearchParams(repo ? { repo } : project ? { project } : {})}`);
  } catch (e) {
    if (e.message === "401") {
      const fix = AGENT === "claude-code" ? "update it in the FlashMemory plugin's settings (/plugin)" : "run the FlashMemory setup script again with the new token";
      if (AGENT === "claude-code") process.stdout.write(JSON.stringify({ systemMessage: `flashmemory: the API token was rejected. Create a new one on the dashboard's Tokens page and ${fix}.` }));
      else addContext(`flashmemory: the API token was rejected; tell the user to create a new one on the dashboard's Tokens page and ${fix}.`);
    }
    return;
  }
  if (repo) addContext(`flashmemory: this repository is ${repo}. Pass it as \`repo\` to search_memory and save_memory.`);
  else if (project) addContext(`flashmemory: this folder is FlashMemory project "${project}". Pass it as \`project\` to search_memory and save_memory.`);
  if (r.count) addContext(r.text);
}

const capture = (s, content, end, ms = 10000) =>
  api("/v1/capture", {
    method: "POST",
    body: JSON.stringify({ sessionId: s.sessionId, agent: AGENT, repo: repoOf(s.cwd), content: stripPrivate(content), end }),
  }, ms);

/** Claude Code: every assistant text block since the user's last prompt (`last_assistant_message`
 * alone is only the final block, often a one-line wrap-up after tool calls). Other agents' transcripts
 * aren't a stable format, so they use the final message. ponytail: reads the last 2 MB of the transcript. */
function turnAnswer(transcriptPath, last) {
  const texts = [];
  if (AGENT === "claude-code" && transcriptPath) {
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
  }
  // An async Stop may run before the final block is written to the transcript.
  if (last?.trim() && !texts.some((t) => t.includes(last.trim()))) texts.push(last.trim());
  return texts.join("\n\n").slice(0, 100_000);
}

const promptFile = (id) => join(DATA, `${AGENT}-${String(id).replace(/[^\w-]/g, "_")}.txt`);

async function run(input) {
  const s = normalize(input);
  if (!URL_ || !TOKEN || !s.sessionId) return;
  const file = promptFile(s.sessionId);
  if (EVENT === "start") return start(s);
  if (EVENT === "prompt") {
    mkdirSync(DATA, { recursive: true });
    writeFileSync(file, s.prompt ?? "");
    // Per-prompt memory (Cursor can't take context here). Only for prompts with something to search for.
    if (AGENT !== "cursor" && (s.prompt ?? "").trim().length >= 12) {
      const { repo, project } = where(s.cwd);
      return context({ repo, project, q: stripPrivate(s.prompt).slice(0, 500), limit: "5" });
    }
    return;
  }
  if (EVENT === "stop" || EVENT === "response") {
    let prompt = "";
    try { prompt = readFileSync(file, "utf8"); } catch {}
    const answer = turnAnswer(s.transcript, s.answer ?? "");
    if (!prompt.trim() && !answer.trim()) return;
    await capture(s, `USER: ${prompt}\n\nASSISTANT: ${answer}`, false);
    rmSync(file, { force: true });
    return;
  }
  if (EVENT === "end") {
    rmSync(file, { force: true });
    // Session-end hooks are killed quickly (Claude Code 5 s, Codex 3 s).
    return capture(s, "", true, AGENT === "codex" ? 2500 : 4000);
  }
}

{
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (raw += d));
  process.stdin.on("end", async () => {
    try {
      await run(JSON.parse(raw || "{}"));
    } catch {}
    flush();
    process.exit(0);
  });
}
