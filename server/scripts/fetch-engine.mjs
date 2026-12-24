// Downloads the knowledge engine's release build for this platform into server/engine/.
//   npm run engine:fetch              latest release
//   npm run engine:fetch -- v0.2.0    a given tag
// FLASHMEMORY_ENGINE_REPO (default xgmemai/memory-extract-engine) names the repository. GITHUB_TOKEN is only
// needed for a private one, or when GitHub's limit for anonymous requests is reached. The file is checked against the release's SHA256SUMS.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const repo = (process.env.FLASHMEMORY_ENGINE_REPO ?? process.env.XGMEM_ENGINE_REPO) || "xgmemai/memory-extract-engine";
const tag = process.argv[2];
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;

let libc = "";
if (process.platform === "linux") libc = process.report.getReport().header.glibcVersionRuntime ? "-gnu" : "-musl";
const platform = `${process.platform}-${process.arch}${libc}.node`;
const file = `flashmemory-engine.${platform}`;

const api = (url, accept = "application/vnd.github+json") =>
  fetch(url, { headers: { ...(token && { authorization: `Bearer ${token}` }), accept, "x-github-api-version": "2022-11-28" }, redirect: "follow" });
const res = await api(`https://api.github.com/repos/${repo}/releases/${tag ? `tags/${tag}` : "latest"}`);
if (!res.ok) throw new Error(`${repo} release ${tag ?? "latest"}: ${res.status} ${await res.text()}${token ? "" : " (setting GITHUB_TOKEN may help)"}`);
const release = await res.json();
const asset = (name) => release.assets.find((a) => a.name === name);
// Releases up to v0.2.0 only have the old name; it is saved under the new one either way.
const published = asset(file) ? file : `xgmem-engine.${platform}`;
if (!asset(published)) throw new Error(`${release.tag_name} has no build for this platform (${file}); it has ${release.assets.map((a) => a.name).join(", ")}`);

const download = async (name) => {
  const r = await api(asset(name).url, "application/octet-stream");
  if (!r.ok) throw new Error(`download ${name}: ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};
const bytes = await download(published);
if (asset("SHA256SUMS")) {
  const sums = (await download("SHA256SUMS")).toString("utf8");
  const want = sums.split("\n").find((l) => l.trim().endsWith(published))?.split(/\s+/)[0];
  const got = createHash("sha256").update(bytes).digest("hex");
  if (want !== got) throw new Error(`${published}: checksum mismatch (release says ${want}, downloaded ${got})`);
}
const dir = path.join(import.meta.dirname, "..", "engine");
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${file}.part`), bytes);
fs.renameSync(path.join(dir, `${file}.part`), path.join(dir, file));
console.log(`engine ${release.tag_name}: ${path.relative(process.cwd(), path.join(dir, file))} (${(bytes.length / 1e6).toFixed(1)} MB)`);
