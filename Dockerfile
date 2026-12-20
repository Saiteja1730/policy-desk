FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY test ./test
RUN npm run build
# Bake the embedding model into the image so the container needs no network at run time.
RUN npm run fetch-model

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 EMBEDDING_MODEL_DIR=/app/models
COPY package*.json ./
# The ONNX runtime ships binaries for every platform and GPU provider; this app only
# runs CPU inference on Linux, so drop the rest to keep the image small.
RUN npm ci --omit=dev \
 && rm -rf node_modules/onnxruntime-node/bin/napi-v3/darwin \
           node_modules/onnxruntime-node/bin/napi-v3/win32 \
           node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_cuda.so \
           node_modules/onnxruntime-node/bin/napi-v3/linux/x64/libonnxruntime_providers_tensorrt.so
COPY --from=build /app/dist ./dist
COPY --from=build /app/models ./models
COPY public ./public
COPY policies ./policies
USER node
EXPOSE 3000
# Seed the demo credentials (idempotent) and then serve. The schema itself is applied by the
# postgres service on first boot, not by this container.
CMD ["sh", "-c", "node dist/src/seed.js && node dist/src/server.js"]
