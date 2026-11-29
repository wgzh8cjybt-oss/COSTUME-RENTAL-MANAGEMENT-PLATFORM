import "dotenv/config";
import { BOT_TEXTS } from "@/bots/client/messages";
import { adminBotApi, clientBotApi } from "@/server/integrations/telegram/bot-api";

/**
 * One-time client bot setup after deploy (needs a public HTTPS APP_BASE_URL):
 * webhook with secret, commands (uk + ru), menu button that opens the Mini App.
 * Usage: npm run bot:setup
 */
async function main() {
  const api = clientBotApi();
  const base = process.env.APP_BASE_URL;
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!api) throw new Error("TELEGRAM_CLIENT_BOT_TOKEN is not set");
  if (!base?.startsWith("https://")) throw new Error("APP_BASE_URL must be a public https:// URL");
  if (!secret || secret.length < 16) throw new Error("TELEGRAM_WEBHOOK_SECRET must be at least 16 characters");
  const me = await api.getMe();
  console.log(`Bot @${me.username}`);
  await api.setWebhook(`${base.replace(/\/$/, "")}/api/telegram/client`, secret);
  for (const lang of ["uk", "ru"] as const) {
    await api.setMyCommands(
      [
        { command: "start", description: BOT_TEXTS.commandStart[lang] },
        { command: "rentals", description: BOT_TEXTS.commandRentals[lang] },
        { command: "help", description: BOT_TEXTS.commandHelp[lang] },
      ],
      lang === "uk" ? undefined : lang,
    );
  }
  await api.setChatMenuButton("Каталог", base);
  console.log("Client bot: webhook, commands and menu button are set.");

  const admin = adminBotApi();
  if (admin) {
    const adminMe = await admin.getMe();
    await admin.setWebhook(`${base.replace(/\/$/, "")}/api/telegram/admin`, secret);
    await admin.setMyCommands([
      { command: "menu", description: "Меню" },
      { command: "logout", description: "Вийти" },
    ]);
    console.log(`Admin bot @${adminMe.username}: webhook and commands are set.`);
  } else {
    console.log("TELEGRAM_ADMIN_BOT_TOKEN is not set: admin bot skipped.");
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
