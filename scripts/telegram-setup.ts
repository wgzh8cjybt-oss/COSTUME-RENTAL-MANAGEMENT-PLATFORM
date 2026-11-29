import "dotenv/config";
import { setupBots } from "@/server/integrations/telegram/setup";

/**
 * Bot setup: webhooks, commands, Mini App menu buttons. `npm start` (scripts/railway-start.mjs) runs it
 * after the web app is up; run it by hand after changing the domain or a token.
 * Usage: npm run bot:setup
 */
setupBots().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
