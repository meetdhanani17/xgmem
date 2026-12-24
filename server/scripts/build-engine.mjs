// Builds the knowledge engine from a local checkout and installs it into server/engine/.
//   npm run engine:build                          ../../memory-extract-engine (next to the FlashMemory checkout)
//   npm run engine:build -- /path/to/engine       a given checkout (or FLASHMEMORY_ENGINE_SRC)
// Needs Rust (https://rustup.rs) and Node 20+; `sh scripts/setup.sh` in the engine checkout sets them up.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const server = path.resolve(import.meta.dirname, "..");
const src = path.resolve(process.argv[2] || (process.env.FLASHMEMORY_ENGINE_SRC ?? process.env.XGMEM_ENGINE_SRC) || path.join(server, "..", "..", "memory-extract-engine"));
if (!fs.existsSync(path.join(src, "scripts", "build.mjs")))
  throw new Error(`No engine checkout at ${src}: clone https://github.com/xgmemai/memory-extract-engine there, or pass its path`);
try {
  execFileSync("cargo", ["--version"], { stdio: "ignore" });
} catch {
  throw new Error("Rust is not installed: run `sh scripts/setup.sh` in the engine checkout (it installs Rust), or see https://rustup.rs");
}

execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: src, stdio: "inherit" });
let libc = "";
if (process.platform === "linux") libc = process.report.getReport().header.glibcVersionRuntime ? "-gnu" : "-musl";
const file = `flashmemory-engine.${process.platform}-${process.arch}${libc}.node`;
const dest = path.join(server, "engine");
fs.mkdirSync(dest, { recursive: true });
// copy then rename: a running server keeps the file it loaded instead of crashing on a rewrite
fs.copyFileSync(path.join(src, file), path.join(dest, `.${file}.tmp`));
fs.renameSync(path.join(dest, `.${file}.tmp`), path.join(dest, file));
console.log(`installed ${path.relative(process.cwd(), path.join(dest, file))} from ${src}; restart the server to load it`);
