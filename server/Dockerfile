FROM node:24.23.0-bookworm-slim AS build
WORKDIR /app
# onnxruntime-node otherwise downloads CUDA libraries at install; the server runs on CPU.
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24.23.0-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production FLASHMEMORY_MODEL_DIR=/app/models PORT=3000
# The embedding model is baked in, so the container needs no internet access at runtime.
ARG MODEL=https://huggingface.co/Qdrant/bge-small-en-v1.5-onnx-Q/resolve/main
ADD --chown=node ${MODEL}/model_optimized.onnx ${MODEL}/tokenizer.json ${MODEL}/tokenizer_config.json /app/models/Qdrant_bge-small-en-v1.5-onnx-Q/
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
# The compiled knowledge engine, when present (see engine/README.md); without it the graph stays off.
COPY engine ./engine
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s \
  CMD node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]
