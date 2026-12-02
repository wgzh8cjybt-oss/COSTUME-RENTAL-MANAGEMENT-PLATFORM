import { miniAppUrl } from "@/bots/client/render";
import { adminBotApi, type ReplyMarkup } from "@/server/integrations/telegram/bot-api";
import { welcomeKnownStaff } from "@/server/services/staff";

/** «📱 Відкрити панель» under the staff welcome (D-093): log in there with the same login and password. */
export function welcomeMarkup(): ReplyMarkup | undefined {
  const url = miniAppUrl("/admin");
  return url ? { inline_keyboard: [[{ text: "📱 Відкрити панель", web_app: { url } }]] } : undefined;
}

/**
 * Right after the owner adds the person, changes their username or asks to send the welcome again (D-094): if they
 * have already written to the admin bot, the welcome goes now. Never fails the owner's action: false = it waits for
 * the person to open the bot and press «Старт».
 */
export async function sendWelcomeIfKnown(staffId: string): Promise<boolean> {
  const api = adminBotApi();
  if (!api) return false;
  const markup = welcomeMarkup();
  try {
    return await welcomeKnownStaff(staffId, (chatId, text) => api.sendMessage(chatId, text, markup ? { reply_markup: markup } : {}));
  } catch (error) {
    console.error(JSON.stringify({ staffWelcome: staffId, error: error instanceof Error ? error.message : String(error) }));
    return false;
  }
}
