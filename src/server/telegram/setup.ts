import type { TelegramApi } from "./bot-api";
import type { Logger } from "./dispatch";
import type { BotCommand } from "./types";

export const CLIENT_COMMANDS: BotCommand[] = [
  { command: "start", description: "Головне меню" },
  { command: "rentals", description: "Мої оренди" },
  { command: "terms", description: "Умови оренди" },
  { command: "help", description: "Допомога" },
];

/**
 * Registers the command list and the menu button of the client bot. The "Каталог" button appears only when a Mini App
 * address is configured, so the bot never shows a button that leads nowhere. A failure is logged and is not fatal:
 * the bot works without these cosmetic settings.
 */
export async function configureClientBot(
  api: Pick<TelegramApi, "setMyCommands" | "setChatMenuButton">,
  options: { miniAppUrl: string | null; logger: Logger },
): Promise<void> {
  try {
    await api.setMyCommands(CLIENT_COMMANDS);
    await api.setChatMenuButton(
      options.miniAppUrl ? { type: "web_app", text: "Каталог", web_app: { url: options.miniAppUrl } } : { type: "commands" },
    );
  } catch (err) {
    options.logger.warn("could not set bot commands or menu button", { error: err instanceof Error ? err.message : String(err) });
  }
}
