import type { Db } from "../db/types";
import { claimUpdate, finishUpdate, type BotName } from "../services/telegram-updates";
import type { TgUpdate } from "./types";

export interface Logger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  info: (m, meta) => console.info(m, meta ?? ""),
  warn: (m, meta) => console.warn(m, meta ?? ""),
  error: (m, meta) => console.error(m, meta ?? ""),
};

/**
 * The single entry point for an incoming update, shared by the webhook and by polling.
 * Processes each update_id at most once at a time and records the outcome; rethrows handler errors after
 * marking the update FAILED so the caller can answer 500 and let Telegram redeliver.
 */
export async function dispatchUpdate(options: {
  db: Db;
  bot: BotName;
  update: TgUpdate;
  handle: (update: TgUpdate) => Promise<void>;
}): Promise<"processed" | "duplicate"> {
  const { db, bot, update, handle } = options;
  if (!(await claimUpdate(db, bot, update.update_id))) return "duplicate";
  try {
    await handle(update);
  } catch (err) {
    await finishUpdate(db, bot, update.update_id, err instanceof Error ? err.message : String(err)).catch(() => undefined);
    throw err;
  }
  await finishUpdate(db, bot, update.update_id);
  return "processed";
}
