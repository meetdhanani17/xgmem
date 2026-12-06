#!/usr/bin/env node
// Connects xgmem to coding agents other than Claude Code (which uses the plugin):
//   XGMEM_TOKEN=<token> node setup.mjs codex|cursor|all [--server https://api.xgmem.meetdhanani.com] [--uninstall]
// For each agent it adds, at user level (all projects):
//   codex:  MCP server in ~/.codex/config.toml, hooks in ~/.codex/hooks.json (approve them once with /hooks)
//   cursor: MCP server in ~/.cursor/mcp.json, hooks in ~/.cursor/hooks.json (also used by Grok Build's agents window)
// The token is stored in ~/.xgmem/agent.json (mode 600) for the hooks and in the agent's MCP config.
// Running it again replaces earlier xgmem entries; other servers and hooks are left alone.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const server = (flag("--server") || process.env.XGMEM_URL || "https://api.xgmem.meetdhanani.com").replace(/\/+$/, "");
const uninstall = args.includes("--uninstall");
const which = args.find((a) => !a.startsWith("--"));
const agents = which === "all" ? ["codex", "cursor"] : [which];
if (!["codex", "cursor"].includes(agents[0])) {
  console.error("usage: XGMEM_TOKEN=<token> node setup.mjs codex|cursor|all [--server URL] [--uninstall]");
  process.exit(1);
}

const HOME = homedir();
const XG = join(HOME, ".xgmem");
const HOOK = join(XG, "hook.mjs");
const MARK = "xgmem/hook.mjs"; // how our hook entries are recognized on re-run / uninstall
const NODE = process.execPath; // absolute: GUI apps often don't have node on PATH

const readJson = (f, fallback) => {
  if (!existsSync(f)) return fallback;
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    throw new Error(`${f} is not valid JSON; fix or move it, then run again`);
  }
};
const writeFile = (f, text, mode) => {
  mkdirSync(dirname(f), { recursive: true });
  if (existsSync(f)) copyFileSync(f, `${f}.bak`); // one backup of the previous version
  writeFileSync(f, text, mode ? { mode } : undefined);
  if (mode) chmodSync(f, mode);
};
const cmd = (agent, event) => `"${NODE}" "${HOOK}" --agent ${agent} ${event}`;

/** Removes our entries from a {Event: [ {hooks:[{command}]} | {command} ]} map, then adds `ours`. */
function mergeHooks(existing, ours) {
  const out = {};
  for (const [event, list] of Object.entries(existing ?? {})) {
    const kept = list
      .map((e) => (e.hooks ? { ...e, hooks: e.hooks.filter((h) => !h.command?.includes(MARK)) } : e))
      .filter((e) => (e.hooks ? e.hooks.length : !e.command?.includes(MARK)));
    if (kept.length) out[event] = kept;
  }
  for (const [event, list] of Object.entries(ours)) out[event] = [...(out[event] ?? []), ...list];
  return out;
}

async function token() {
  if (uninstall) return "";
  if (process.env.XGMEM_TOKEN) return process.env.XGMEM_TOKEN.trim();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const t = (await rl.question(`xgmem API token (create one at the dashboard's Tokens page): `)).trim();
  rl.close();
  if (!t) throw new Error("no token given");
  return t;
}

// ---------- codex ----------

function codex(tok) {
  const dir = join(HOME, ".codex");
  // MCP server: replace any earlier [mcp_servers.xgmem] table (and its subtables) in config.toml.
  const cfgFile = join(dir, "config.toml");
  const cfg = existsSync(cfgFile) ? readFileSync(cfgFile, "utf8") : "";
  const kept = cfg.replace(/^\[mcp_servers\.xgmem(?:\.[^\]]+)?\][\s\S]*?(?=^\[(?!mcp_servers\.xgmem)|(?![\s\S]))/gm, "").trimEnd();
  const block = uninstall
    ? ""
    : `\n\n[mcp_servers.xgmem]\nurl = ${JSON.stringify(`${server}/mcp`)}\nhttp_headers = { "Authorization" = ${JSON.stringify(`Bearer ${tok}`)}, "x-xgmem-agent" = "codex" }\n`;
  writeFile(cfgFile, (kept + block).trimStart() + (kept || block ? "\n" : ""), 0o600);
  if (/^\[hooks/m.test(kept)) console.warn("  note: ~/.codex/config.toml also declares [hooks]; Codex warns when both it and hooks.json define hooks.");

  const hooksFile = join(dir, "hooks.json");
  const h = readJson(hooksFile, {});
  const one = (event, extra = {}) => [{ ...(extra.matcher ? { matcher: extra.matcher } : {}), hooks: [{ type: "command", command: cmd("codex", event), ...extra.opts }] }];
  h.hooks = mergeHooks(
    h.hooks,
    uninstall
      ? {}
      : {
          SessionStart: one("start", { matcher: "startup|resume|clear|compact", opts: { timeout: 10, statusMessage: "Loading xgmem memory" } }),
          UserPromptSubmit: one("prompt", { opts: { timeout: 5 } }),
          Stop: one("stop", { opts: { timeout: 15, async: true } }),
          SessionEnd: one("end", { opts: { timeout: 3 } }),
        }
  );
  writeFile(hooksFile, JSON.stringify(h, null, 2) + "\n");
  console.log(uninstall ? "codex: removed" : "codex: MCP server in ~/.codex/config.toml, hooks in ~/.codex/hooks.json. Start codex and approve the xgmem hooks in /hooks (Codex asks again whenever they change).");
}

// ---------- cursor (and Grok Build's agents window, which reads the same files) ----------

function cursor(tok) {
  const dir = join(HOME, ".cursor");
  const mcpFile = join(dir, "mcp.json");
  const mcp = readJson(mcpFile, {});
  mcp.mcpServers ??= {};
  if (uninstall) delete mcp.mcpServers.xgmem;
  else mcp.mcpServers.xgmem = { url: `${server}/mcp`, headers: { Authorization: `Bearer ${tok}`, "x-xgmem-agent": "cursor" } };
  writeFile(mcpFile, JSON.stringify(mcp, null, 2) + "\n", 0o600);

  const hooksFile = join(dir, "hooks.json");
  const h = readJson(hooksFile, { version: 1 });
  h.version ??= 1;
  h.hooks = mergeHooks(
    h.hooks,
    uninstall
      ? {}
      : {
          sessionStart: [{ command: cmd("cursor", "start"), timeout: 10 }],
          beforeSubmitPrompt: [{ command: cmd("cursor", "prompt"), timeout: 5 }],
          afterAgentResponse: [{ command: cmd("cursor", "response"), timeout: 15 }],
          sessionEnd: [{ command: cmd("cursor", "end"), timeout: 5 }],
        }
  );
  writeFile(hooksFile, JSON.stringify(h, null, 2) + "\n");
  console.log(uninstall ? "cursor: removed" : "cursor: MCP server in ~/.cursor/mcp.json, hooks in ~/.cursor/hooks.json. Restart Cursor (or reload the window).");
}

try {
  const tok = await token();
  if (!uninstall) {
    // Check the token before writing it anywhere.
    const r = await fetch(`${server}/v1/me`, { headers: { authorization: `Bearer ${tok}` }, signal: AbortSignal.timeout(10000) }).catch((e) => ({ ok: false, status: e.message }));
    if (!r.ok) throw new Error(`the server at ${server} rejected the token (${r.status})`);
    mkdirSync(XG, { recursive: true });
    copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "hook.mjs"), HOOK);
    writeFile(join(XG, "agent.json"), JSON.stringify({ server_url: server, api_token: tok }, null, 2) + "\n", 0o600);
  }
  for (const a of agents) (a === "codex" ? codex : cursor)(tok);
  if (uninstall && which === "all") {
    rmSync(HOOK, { force: true });
    rmSync(join(XG, "agent.json"), { force: true });
  }
} catch (e) {
  console.error(`xgmem setup failed: ${e.message}`);
  process.exit(1);
}
