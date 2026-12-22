# FlashMemory MCP memory server
# Debian slim, not Alpine: onnxruntime-node ships glibc binaries only.
FROM node:24.23.0-bookworm-slim AS builder
WORKDIR /app
COPY package*.json tsconfig.json index.ts ./
# npm ci runs `prepare`, which builds dist/. Skip onnxruntime's CUDA download (CPU only; its URL 404s).
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci && npm prune --omit=dev

FROM node:24.23.0-bookworm-slim
WORKDIR /app
COPY --from=builder /app/package.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
ENV NODE_ENV=production FLASHMEMORY_HOME=/data FLASHMEMORY_MODEL_DIR=/data/models
VOLUME ["/data"]
ENTRYPOINT ["node", "dist/index.js"]
