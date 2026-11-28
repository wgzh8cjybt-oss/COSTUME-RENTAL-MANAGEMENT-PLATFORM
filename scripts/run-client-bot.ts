// Starts the client Telegram bot: handlers, the notification worker and either long polling or the webhook server.
// Configuration comes only from the environment (.env locally, server variables in production). Run: bun run bot:client
import { serve } from "bun";
import { CLIENT_WEBHOOK_PATH, ConfigError, loadClientBotConfig, type ClientBotConfig } from "../src/server/config";
import { createBunDb } from "../src/server/db/bun-sql";
import { runNotificationWorker } from "../src/server/services/notification-worker";
import { TelegramApi } from "../src/server/telegram/bot-api";
import { createClientBot } from "../src/server/telegram/client-bot";
import { consoleLogger as logger } from "../src/server/telegram/dispatch";
import { runPolling } from "../src/server/telegram/polling";
import { configureClientBot } from "../src/server/telegram/setup";
import { createWebhookHandler } from "../src/server/telegram/webhook";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

let config: ClientBotConfig;
try {
  config = loadClientBotConfig(process.env);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const db = createBunDb(config.databaseUrl, { max: 10 });
const api = new TelegramApi({ token: config.botToken, ...(config.telegramApiBase ? { baseUrl: config.telegramApiBase } : {}) });
const abort = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    logger.info(`${signal} received, shutting down`);
    abort.abort();
  });
}

// Check the token before anything else. Errors never contain the token.
try {
  const me = await api.getMe();
  logger.info(`client bot @${me.username} is connected`, {
    mode: config.mode,
    catalogButton: config.miniAppUrl ? "on" : "off (MINI_APP_URL is not set)",
  });
} catch (err) {
  logger.error("Cannot reach Telegram or the bot token is not accepted", { error: message(err) });
  await db.close();
  process.exit(1);
}

await configureClientBot(api, { miniAppUrl: config.miniAppUrl, logger });
const handle = createClientBot({ db, api, miniAppUrl: config.miniAppUrl });
const worker = runNotificationWorker({ db, api, logger, signal: abort.signal });

let polling: Promise<void> | null = null;
let server: { port: number; stop(closeActiveConnections?: boolean): void } | null = null;

if (config.mode === "polling") {
  polling = runPolling({ db, bot: "client", api, handle, signal: abort.signal, logger }).catch((err) => {
    logger.error("polling stopped", { error: message(err) });
    process.exitCode = 1;
    abort.abort();
  });
} else {
  const webhook = createWebhookHandler({ secretToken: config.webhookSecret!, db, bot: "client", handle, logger });
  server = serve({
    port: config.port,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === CLIENT_WEBHOOK_PATH) return webhook(request);
      if (pathname === "/healthz") {
        try {
          await db.query("SELECT 1");
          return new Response("ok");
        } catch {
          return new Response("database unavailable", { status: 503 });
        }
      }
      return new Response("Not found", { status: 404 });
    },
  });
  logger.info(`webhook server listening on port ${server.port}`);
  logger.info("Register the webhook with Telegram once: bun run bot:client:webhook");
}

await new Promise<void>((resolve) => {
  if (abort.signal.aborted) resolve();
  else abort.signal.addEventListener("abort", () => resolve(), { once: true });
});
server?.stop();
await Promise.allSettled([worker, polling]);
await db.close();
logger.info("stopped");
process.exit(process.exitCode ?? 0); // do not wait for leftover timers (for example a long-poll timeout)
