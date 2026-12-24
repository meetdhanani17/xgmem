# Knowledge engine

The knowledge graph's memory extractor, reconciliation and ranking are a separate, compiled
component written in Rust ([xgmemai/memory-extract-engine](https://github.com/xgmemai/memory-extract-engine)),
loaded by the server as a native Node.js addon. Put its build for the server's platform
here, named as Node reports the platform:

```
server/engine/flashmemory-engine.linux-x64-gnu.node    # Linux x64, glibc (the Docker image)
server/engine/flashmemory-engine.linux-arm64-gnu.node  # Linux arm64, glibc
server/engine/flashmemory-engine.darwin-arm64.node     # macOS on Apple silicon
```

or set `FLASHMEMORY_ENGINE=/path/to/the.node`. Files under the old name, `xgmem-engine.*`, still load when
there is no new one. `.node` files here are git-ignored; the Docker build
copies this folder into the image, so put the file here before `docker compose build`.

## Getting it

| | Needs | Command (in `server/`) |
| --- | --- | --- |
| Release build | nothing | `npm run engine:fetch` (latest) or `... -- v0.2.0` |
| Build from source | the engine checkout and Rust (its `scripts/setup.sh` installs Rust) | `npm run engine:build` (checkout next to this repo) or `... -- /path/to/engine` |
| Docker image build, any OS | Docker | in the engine checkout: `docker build --output type=local,dest=<FlashMemory>/server/engine .` |

`FLASHMEMORY_ENGINE_REPO` overrides the repository `engine:fetch` downloads from (default
`xgmemai/memory-extract-engine`); `FLASHMEMORY_ENGINE_SRC` the checkout `engine:build` uses. Both install
by copying then renaming, so a running server keeps the file it loaded; restart it to load a new one.

Without the engine, the server runs normally with the knowledge graph off (memories, search and
capture are unaffected), and logs why at startup when `FLASHMEMORY_FALKORDB_URL` is set.
