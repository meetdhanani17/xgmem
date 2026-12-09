# Knowledge engine

The knowledge graph's memory extractor, reconciliation and ranking are a separate, compiled
component (a Node.js addon), not part of this repository. Put its build for the server's platform
here, named as Node reports the platform:

```
server/engine/xgmem-engine.linux-x64-gnu.node    # Linux x64, glibc (the Docker image)
server/engine/xgmem-engine.darwin-arm64.node     # macOS on Apple silicon
```

or set `XGMEM_ENGINE=/path/to/the.node`. `.node` files here are git-ignored; the Docker build
copies this folder into the image.

Without the engine, the server runs normally with the knowledge graph off (memories, search and
capture are unaffected), and logs why at startup when `XGMEM_FALKORDB_URL` is set.
