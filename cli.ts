#!/usr/bin/env node
// Entry point (the `xgmem` bin). Kept free of Node 22-only imports so it runs on any Node:
// MCP clients start `npx xgmem` with whatever `node` is first on their PATH, which is often
// an older default even when a newer Node is installed (nvm, fnm, volta, Homebrew, ...).
// On an old Node it finds a newer install and re-runs itself with it; otherwise it explains the fix.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN: [number, number] = [22, 16]; // node:sqlite with FTS5 (22.13-22.15 lack it)

const parse = (v: string) => v.replace(/^v/, "").split(".").map(Number) as [number, number, number];
const ok = (v: string) => {
  const [maj, min] = parse(v);
  return maj > MIN[0] || (maj === MIN[0] && min >= MIN[1]);
};
const newer = (a: string, b: string) => {
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

// Node binaries installed by common version managers and installers.
function candidates(): string[] {
  const home = os.homedir();
  const win = process.platform === "win32";
  const exe = win ? "node.exe" : "node";
  const env = process.env;
  const out: string[] = [];
  const sub = (dir: string | undefined, ...rest: string[]) => {
    if (!dir) return;
    try {
      for (const d of fs.readdirSync(dir)) out.push(path.join(dir, d, ...rest, exe));
    } catch {}
  };
  sub(path.join(env.NVM_DIR ?? path.join(home, ".nvm"), "versions", "node"), "bin");
  for (const fnm of [env.FNM_DIR, path.join(home, ".local/share/fnm"), path.join(home, "Library/Application Support/fnm"), env.APPDATA && path.join(env.APPDATA, "fnm")])
    sub(fnm && path.join(fnm, "node-versions"), "installation", ...(win ? [] : ["bin"]));
  sub(path.join(env.VOLTA_HOME ?? (win && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Volta") : path.join(home, ".volta")), "tools", "image", "node"), ...(win ? [] : ["bin"]));
  sub(path.join(env.ASDF_DATA_DIR ?? path.join(home, ".asdf"), "installs", "nodejs"), "bin");
  sub(path.join(env.MISE_DATA_DIR ?? path.join(home, ".local/share/mise"), "installs", "node"), "bin");
  sub(path.join(env.N_PREFIX ?? "/usr/local", "n", "versions", "node"), "bin");
  sub(env.NVM_HOME); // nvm-windows: %NVM_HOME%\v22.x.x\node.exe
  for (const brew of ["/opt/homebrew/opt", "/usr/local/opt"])
    try {
      for (const d of fs.readdirSync(brew)) if (/^node(@\d+)?$/.test(d)) out.push(path.join(brew, d, "bin", exe));
    } catch {}
  out.push("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node");
  if (win && env.ProgramFiles) out.push(path.join(env.ProgramFiles, "nodejs", exe));
  return out;
}

function findNode(): { bin: string; version: string } | undefined {
  let best: { bin: string; version: string } | undefined;
  const seen = new Set<string>();
  for (const c of candidates()) {
    let real: string;
    try {
      real = fs.realpathSync(c);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    // The folder name usually holds the version (v22.16.0); otherwise ask the binary.
    let version = /v?(\d+\.\d+\.\d+)/.exec(c)?.[1] ?? "";
    if (!version)
      try {
        version = execFileSync(real, ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
      } catch {
        continue;
      }
    if (ok(version) && (!best || newer(version, best.version))) best = { bin: real, version };
  }
  return best;
}

if (ok(process.versions.node)) {
  await import("./index.js");
} else {
  const found = process.env.XGMEM_REEXEC ? undefined : findNode();
  if (!found) {
    console.error(
      `xgmem needs Node.js ${MIN.join(".")} or newer, but this is Node ${process.version} (${process.execPath}) ` +
        `and no newer Node was found.\nInstall Node 22.16 or newer, for example \`nvm install 22\`, ` +
        `\`brew install node\` or https://nodejs.org, then start xgmem again.`,
    );
    process.exit(1);
  }
  if (process.argv.includes("--check"))
    console.log(`Default Node is ${process.version}; using Node v${found.version.replace(/^v/, "")} at ${found.bin}`);
  const child = spawn(found.bin, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, XGMEM_REEXEC: "1" },
  });
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
  child.on("exit", (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
}
