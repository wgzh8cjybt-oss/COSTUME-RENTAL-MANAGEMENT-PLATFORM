# Production image (Railway or any Docker host). Secrets are never baked in: they come from the
# platform's variables at runtime. One container runs migrations, the web app (Next.js: Mini App,
# API, bot webhooks) and the background worker: see scripts/railway-start.mjs.
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NEXT_TELEMETRY_DISABLED=1

# Dependencies first (cached between builds). `npm ci` runs `prisma generate` (postinstall), which needs
# the schema and prisma.config.ts. devDependencies stay installed: the worker runs through tsx and
# migrations through the prisma CLI.
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "scripts/railway-start.mjs"]
