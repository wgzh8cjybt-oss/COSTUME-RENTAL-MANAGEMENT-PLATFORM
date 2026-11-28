// Registers the client bot's webhook with Telegram (or removes it with --delete).
// Needs CLIENT_BOT_TOKEN, CLIENT_BOT_WEBHOOK_SECRET and PUBLIC_BASE_URL from the environment.
// Prints the address only: never the token or the secret. Run: bun run bot:client:webhook [--delete]
import { CLIENT_WEBHOOK_PATH, ConfigError, loadClientBotConfig, type ClientBotConfig } from "../src/server/config";
import { TelegramApi } from "../src/server/telegram/bot-api";
import { CLIENT_ALLOWED_UPDATES } from "../src/server/telegram/polling";

let config: ClientBotConfig;
try {
  config = loadClientBotConfig({ ...process.env, BOT_MODE: "webhook" });
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const api = new TelegramApi({ token: config.botToken, ...(config.telegramApiBase ? { baseUrl: config.telegramApiBase } : {}) });

try {
  if (process.argv.includes("--delete")) {
    await api.deleteWebhook(false);
    console.log("Webhook removed. Start the bot with BOT_MODE=polling, or register the webhook again.");
  } else {
    const url = `${config.publicBaseUrl}${CLIENT_WEBHOOK_PATH}`;
    await api.setWebhook(url, { secretToken: config.webhookSecret!, allowedUpdates: CLIENT_ALLOWED_UPDATES });
    console.log(`Webhook registered: ${url}`);
  }
} catch (err) {
  console.error(`Telegram refused the request: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
