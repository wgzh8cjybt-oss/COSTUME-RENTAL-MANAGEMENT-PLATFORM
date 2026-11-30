import "dotenv/config";
import { processAdminUpdate } from "@/bots/admin/handler";
import { processClientUpdate } from "@/bots/client/handler";
import { getStorage } from "@/server/integrations/storage";
import { ADMIN_BOT_UPDATES, adminBotApi, CLIENT_BOT_UPDATES, clientBotApi } from "@/server/integrations/telegram/bot-api";

/**
 * Local development without a public server: removes the webhook and long-polls updates,
 * using exactly the same handler as the webhook. Do not run in production next to a webhook.
 * Usage: npm run bot:poll            (client bot)
 *        npm run bot:poll -- admin   (admin bot)
 */
async function main() {
  const admin = process.argv.includes("admin");
  const api = admin ? adminBotApi() : clientBotApi();
  if (!api) throw new Error(`${admin ? "TELEGRAM_ADMIN_BOT_TOKEN" : "TELEGRAM_CLIENT_BOT_TOKEN"} is not set`);
  const storage = getStorage();
  const me = await api.getMe();
  await api.deleteWebhook();
  console.log(`Polling @${me.username}… (Ctrl+C to stop)`);
  let offset = 0;
  for (;;) {
    try {
      const updates = await api.getUpdates(offset, 25, admin ? ADMIN_BOT_UPDATES : CLIENT_BOT_UPDATES);
      for (const u of updates) {
        offset = u.update_id + 1;
        if (admin) await processAdminUpdate(u, { api, storage });
        else await processClientUpdate(u, api);
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

void main();
