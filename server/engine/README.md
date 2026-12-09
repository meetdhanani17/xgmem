# Knowledge engine

The knowledge graph's memory extractor, reconciliation and ranking are a separate, compiled
component (a Node.js addon), not part of this repository. Put its build for the server's platform
here, named as Node reports the platform:

```
server/engine/xgmem-engine.linux-x64-gnu.node    # Linux x64, glibc (the Docker image)
server/engine/xgmem-engine.darwin-arm64.node     # macOS on Apple silicon
```

or set `XGMEM_ENGINE=/path/to/the.node`. To download the release build for this platform:

```bash
GITHUB_TOKEN=<token that can read the engine repo> npm run engine:fetch            # latest
GITHUB_TOKEN=<token that can read the engine repo> npm run engine:fetch -- v0.1.0  # a given tag
```

`XGMEM_ENGINE_REPO` overrides the repository (default `xgmemai/memory-extract-engine`). Run it
before `docker build` / `docker compose build`: the image copies this folder. `.node` files here are git-ignored; the Docker build
copies this folder into the image.

Without the engine, the server runs normally with the knowledge graph off (memories, search and
capture are unaffected), and logs why at startup when `XGMEM_FALKORDB_URL` is set.
