import { clientBotApi, TelegramApiError, type TelegramBotApi } from "@/server/integrations/telegram/bot-api";
import { jobHandlers } from "./queue";

/** Deletes the client bot's greeting in a group after N minutes (stage 6C). */
export const DELETE_CLIENT_MESSAGE_JOB = "telegram.client.deleteMessage";

export async function deleteClientMessage(api: TelegramBotApi, payload: unknown): Promise<void> {
  const p = payload as { chatId: string; messageId: number };
  try {
    await api.deleteMessage(BigInt(p.chatId), p.messageId);
  } catch (error) {
    // Already deleted by an admin, or too old to delete: nothing left to do.
    if (error instanceof TelegramApiError && error.errorCode === 400) return;
    throw error;
  }
}

jobHandlers.set(DELETE_CLIENT_MESSAGE_JOB, async (payload) => {
  const api = clientBotApi();
  if (!api) throw new Error("TELEGRAM_CLIENT_BOT_TOKEN is not set");
  await deleteClientMessage(api, payload);
});
