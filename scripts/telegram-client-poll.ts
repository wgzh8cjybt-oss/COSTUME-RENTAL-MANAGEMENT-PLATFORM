import "dotenv/config";
import { processClientUpdate } from "@/bots/client/handler";
import { clientBotApi } from "@/server/integrations/telegram/bot-api";

/**
 * Local development without a public server: removes the webhook and long-polls updates,
 * using exactly the same handler as the webhook. Do not run in production next to a webhook.
 * Usage: npm run bot:poll
 */
async function main() {
  const api = clientBotApi();
  if (!api) throw new Error("TELEGRAM_CLIENT_BOT_TOKEN is not set");
  const me = await api.getMe();
  await api.deleteWebhook();
  console.log(`Polling @${me.username}… (Ctrl+C to stop)`);
  let offset = 0;
  for (;;) {
    try {
      const updates = await api.getUpdates(offset, 25);
      for (const u of updates) {
        offset = u.update_id + 1;
        await processClientUpdate(u, api);
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

void main();
