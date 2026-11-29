import { BOT_TEXTS } from "@/bots/client/messages";
import { adminBotApi, clientBotApi, webhookSecret } from "./bot-api";

/**
 * Idempotent bot setup (webhooks, commands, Mini App menu button). `npm start`
 * (scripts/railway-start.mjs) runs it after the web app is up; also `npm run bot:setup`.
 */
export async function setupBots(log: (msg: string) => void = console.log): Promise<void> {
  const base = process.env.APP_BASE_URL?.replace(/\/$/, "");
  if (!base?.startsWith("https://")) {
    log("Bot setup skipped: APP_BASE_URL must be a public https:// URL.");
    return;
  }
  const client = clientBotApi();
  if (client) {
    const me = await client.getMe();
    await client.setWebhook(`${base}/api/telegram/client`, webhookSecret(process.env.TELEGRAM_CLIENT_BOT_TOKEN!));
    for (const lang of ["uk", "ru"] as const) {
      await client.setMyCommands(
        [
          { command: "start", description: BOT_TEXTS.commandStart[lang] },
          { command: "rentals", description: BOT_TEXTS.commandRentals[lang] },
          { command: "help", description: BOT_TEXTS.commandHelp[lang] },
        ],
        lang === "uk" ? undefined : lang,
      );
    }
    await client.setChatMenuButton("Каталог", base);
    log(`Client bot @${me.username}: webhook, commands and the Mini App button are set.`);
  } else {
    log("TELEGRAM_CLIENT_BOT_TOKEN is not set: client bot skipped.");
  }
  const admin = adminBotApi();
  if (admin) {
    const me = await admin.getMe();
    await admin.setWebhook(`${base}/api/telegram/admin`, webhookSecret(process.env.TELEGRAM_ADMIN_BOT_TOKEN!));
    await admin.setMyCommands([
      { command: "menu", description: "Меню" },
      { command: "logout", description: "Вийти" },
    ]);
    await admin.setChatMenuButton("Панель", `${base}/admin`);
    log(`Admin bot @${me.username}: webhook, commands and the panel button are set.`);
  } else {
    log("TELEGRAM_ADMIN_BOT_TOKEN is not set: admin bot skipped.");
  }
}
