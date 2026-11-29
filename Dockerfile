# Production image for the client Telegram bot (Railway or any Docker host).
# Secrets are NOT baked in: DATABASE_URL, CLIENT_BOT_TOKEN etc. come from the platform's variables at runtime.
FROM oven/bun:1.4.4-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
RUN bun install --production
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY prisma ./prisma
USER bun
# Apply pending migrations, then start the bot (long polling by default, no public address needed).
CMD ["sh", "-c", "bun run scripts/migrate.ts && exec bun run scripts/run-client-bot.ts"]
