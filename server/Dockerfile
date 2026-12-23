FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine
# ffmpeg makes the 360p / audio-only qualities (on-demand HLS transcoding)
RUN apk add --no-cache ffmpeg
ENV NODE_ENV=production PORT=4810 DB_PATH=/data/jovial.db
WORKDIR /app
COPY package.json package-lock.json ./
# onnxruntime-web (speech detector for skip detection) ships many browser builds; keep the one Node loads
RUN npm ci --omit=dev && npm cache clean --force \
  && cd node_modules/onnxruntime-web/dist \
  && find . -type f ! -name 'ort.node.min.*js' ! -name 'ort-wasm-simd-threaded.mjs' ! -name 'ort-wasm-simd-threaded.wasm' -delete
COPY --from=build /app/dist ./dist
COPY models ./models
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4810
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT}/health || exit 1
CMD ["node", "dist/index.js"]
