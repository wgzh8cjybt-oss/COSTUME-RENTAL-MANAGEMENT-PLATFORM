import type { Db } from "../db/types";
import { releaseStaleClaims, type BotName } from "../services/telegram-updates";
import { sleep as defaultSleep } from "../util/sleep";
import { TelegramApiError, type TelegramApi } from "./bot-api";
import { consoleLogger, dispatchUpdate, type Logger } from "./dispatch";
import type { TgUpdate } from "./types";

export const CLIENT_ALLOWED_UPDATES = ["message", "callback_query", "my_chat_member"];

export interface PollingOptions {
  db: Db;
  bot: BotName;
  api: Pick<TelegramApi, "getUpdates" | "deleteWebhook">;
  handle: (update: TgUpdate) => Promise<void>;
  signal: AbortSignal;
  logger?: Logger;
  allowedUpdates?: string[];
  longPollSeconds?: number;
  /** Replaceable in tests so waiting does not take real time. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const backoffMs = (failures: number) => Math.min(1000 * 2 ** Math.min(Math.max(failures - 1, 0), 5), 30_000);

/**
 * Long polling, for development and for servers without a public HTTPS address. It shares dispatchUpdate with the
 * webhook, so an update is processed once even if Telegram delivers it twice. It never skips past a failing update:
 * it asks for it again (with backoff) until the update succeeds or its attempts are used up in telegram_updates.
 */
export async function runPolling(options: PollingOptions): Promise<void> {
  const { db, bot, api, handle, signal } = options;
  const logger = options.logger ?? consoleLogger;
  const sleep = options.sleep ?? defaultSleep;
  const longPoll = options.longPollSeconds ?? 30;

  // Polling and a webhook exclude each other (getUpdates answers 409 while a webhook is set). Pending updates are kept.
  await api.deleteWebhook(false);
  // There is exactly one polling consumer, so any claim still marked PROCESSING belongs to a process that died.
  const released = await releaseStaleClaims(db, bot);
  if (released > 0) logger.warn("released updates left unfinished by a previous run", { count: released });

  let offset: number | undefined;
  let failures = 0;
  while (!signal.aborted) {
    let updates: TgUpdate[];
    try {
      updates = await api.getUpdates(
        { ...(offset === undefined ? {} : { offset }), timeout: longPoll, allowed_updates: options.allowedUpdates ?? CLIENT_ALLOWED_UPDATES },
        AbortSignal.any([signal, AbortSignal.timeout((longPoll + 10) * 1000)]),
      );
    } catch (err) {
      if (signal.aborted) break;
      failures++;
      const waitMs = err instanceof TelegramApiError && err.isRateLimited ? (err.retryAfterSeconds ?? 1) * 1000 : backoffMs(failures);
      logger.warn("getUpdates failed, waiting before the next try", { error: err instanceof Error ? err.message : String(err), waitMs });
      await sleep(waitMs, signal);
      continue;
    }
    failures = 0;

    for (const update of updates) {
      try {
        await dispatchUpdate({ db, bot, update, handle });
        offset = update.update_id + 1;
      } catch (err) {
        failures++;
        // Update contents are personal data: log only the id and the error text.
        logger.error("update handler failed, it will be asked for again", {
          updateId: update.update_id,
          error: err instanceof Error ? err.message : String(err),
        });
        offset = update.update_id;
        await sleep(backoffMs(failures), signal);
        break;
      }
    }
  }
}
