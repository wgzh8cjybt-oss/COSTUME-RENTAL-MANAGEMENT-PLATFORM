# Production image (Railway or any Docker host). Secrets are never baked in: they come from the
# platform's variables at runtime. One container runs migrations, the web app (Next.js: Mini App,
# API, bot webhooks) and the background worker: see scripts/railway-start.mjs.
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NEXT_TELEMETRY_DISABLED=1

# Background-removal model (D-002, ~224 MB): downloaded once and checked by SHA-256. Its own layer before
# the dependencies, so the build cache keeps it until scripts/fetch-model.mjs changes.
COPY scripts/fetch-model.mjs scripts/fetch-model.mjs
RUN node scripts/fetch-model.mjs

# Dependencies first (cached between builds). `npm ci` runs `prisma generate` (postinstall), which needs
# the schema and prisma.config.ts. devDependencies stay installed: the worker runs through tsx and
# migrations through the prisma CLI. onnxruntime-node runs on the CPU only: its optional CUDA download is
# skipped and the macOS/Windows binaries are removed (~220 MB).
ENV ONNXRUNTIME_NODE_INSTALL=skip
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci \
  && rm -rf node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "scripts/railway-start.mjs"]
