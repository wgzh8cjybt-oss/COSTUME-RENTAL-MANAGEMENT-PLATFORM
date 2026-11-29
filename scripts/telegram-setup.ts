import "dotenv/config";
import { setupBots } from "@/server/integrations/telegram/setup";

/**
 * Manual bot setup (the app also does this on every start when APP_BASE_URL is https).
 * Usage: npm run bot:setup
 */
setupBots().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
