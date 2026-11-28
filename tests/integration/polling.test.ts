import { beforeEach, describe, expect, it } from "../helpers/test-api";
import { resetDb, testDb } from "../helpers/db";
import { TelegramApiError } from "../../src/server/telegram/bot-api";
import { CLIENT_ALLOWED_UPDATES, runPolling } from "../../src/server/telegram/polling";
import { claimUpdate, finishUpdate } from "../../src/server/services/telegram-updates";
import type { TgUpdate } from "../../src/server/telegram/types";

const db = testDb();
const quiet = { info() {}, warn() {}, error() {} };
const update = (id: number): TgUpdate => ({
  update_id: id,
  message: { message_id: id, from: { id: 777, first_name: "Test" }, chat: { id: 777, type: "private" }, date: 1, text: "hi" },
});

/**
 * Behaves like Telegram: an update stays in the queue and is returned again until a later call passes an offset
 * above its id. When the queue is empty the loop is stopped, so a test can simply await runPolling().
 */
function fakeTelegram(initial: TgUpdate[], failNext: Error[] = []) {
  let pending = [...initial];
  const calls: { offset?: number; allowed_updates?: string[] }[] = [];
  const abort = new AbortController();
  let webhookDeletions = 0;
  return {
    abort,
    calls,
    get webhookDeletions() {
      return webhookDeletions;
    },
    api: {
      deleteWebhook: async () => {
        webhookDeletions++;
        return true as const;
      },
      getUpdates: async (params: { offset?: number; allowed_updates?: string[] }) => {
        calls.push(params);
        const failure = failNext.shift();
        if (failure) throw failure;
        if (params.offset !== undefined) pending = pending.filter((u) => u.update_id >= params.offset!);
        if (pending.length === 0) abort.abort();
        return pending.slice();
      },
    },
  };
}

const run = (telegram: ReturnType<typeof fakeTelegram>, handle: (u: TgUpdate) => Promise<void>, waits: number[] = []) =>
  runPolling({
    db,
    bot: "client",
    api: telegram.api,
    handle,
    signal: telegram.abort.signal,
    logger: quiet,
    sleep: async (ms) => void waits.push(ms),
  });

describe("long polling", () => {
  beforeEach(resetDb);

  it("removes the webhook first, asks only for the update types the bot uses, and moves the offset forward", async () => {
    const telegram = fakeTelegram([update(1), update(2), update(3)]);
    const handled: number[] = [];
    await run(telegram, async (u) => void handled.push(u.update_id));
    expect(handled).toEqual([1, 2, 3]);
    expect(telegram.webhookDeletions).toBe(1);
    expect(telegram.calls[0]!.offset).toBeUndefined();
    expect(telegram.calls[0]!.allowed_updates).toEqual(CLIENT_ALLOWED_UPDATES);
    expect(telegram.calls[1]!.offset).toBe(4);
  });

  it("does not handle an update that was already processed, for example before a restart", async () => {
    await claimUpdate(db, "client", 1);
    await finishUpdate(db, "client", 1);
    const telegram = fakeTelegram([update(1), update(2)]);
    const handled: number[] = [];
    await run(telegram, async (u) => void handled.push(u.update_id));
    expect(handled).toEqual([2]);
  });

  it("picks up an update that a crashed process had claimed but not finished", async () => {
    await db.query(
      `INSERT INTO telegram_updates (bot, update_id, status, attempts, locked_until)
       VALUES ('client', 1, 'PROCESSING', 1, now() + interval '2 minutes')`,
    );
    const telegram = fakeTelegram([update(1)]);
    const handled: number[] = [];
    await run(telegram, async (u) => void handled.push(u.update_id));
    expect(handled).toEqual([1]);
  });

  it("asks again for an update whose handler failed instead of skipping it", async () => {
    const telegram = fakeTelegram([update(1), update(2)]);
    const handled: number[] = [];
    const waits: number[] = [];
    let failedOnce = false;
    await run(
      telegram,
      async (u) => {
        handled.push(u.update_id);
        if (u.update_id === 2 && !failedOnce) {
          failedOnce = true;
          throw new Error("boom");
        }
      },
      waits,
    );
    expect(handled).toEqual([1, 2, 2]);
    expect(telegram.calls.map((c) => c.offset)).toEqual([undefined, 2, 3]);
    expect(waits).toEqual([1000]);
    const [row] = await db.query<{ status: string; attempts: number }>("SELECT status::text AS status, attempts FROM telegram_updates WHERE update_id = 2");
    expect(row).toMatchObject({ status: "DONE", attempts: 2 });
  });

  it("drops a poison update after 5 attempts and carries on with the next one", async () => {
    const telegram = fakeTelegram([update(1), update(2)]);
    const handled: number[] = [];
    await run(telegram, async (u) => {
      handled.push(u.update_id);
      if (u.update_id === 1) throw new Error("always fails");
    });
    expect(handled.filter((id) => id === 1)).toHaveLength(5);
    expect(handled.filter((id) => id === 2)).toHaveLength(1);
    const [row] = await db.query<{ status: string; attempts: number }>("SELECT status::text AS status, attempts FROM telegram_updates WHERE update_id = 1");
    expect(row).toMatchObject({ status: "FAILED", attempts: 5 });
  });

  it("backs off after a network error and carries on", async () => {
    const telegram = fakeTelegram([update(1)], [new TelegramApiError("getUpdates", undefined, "network error: connection reset")]);
    const handled: number[] = [];
    const waits: number[] = [];
    await run(telegram, async (u) => void handled.push(u.update_id), waits);
    expect(handled).toEqual([1]);
    expect(waits).toEqual([1000]);
  });

  it("obeys retry_after when Telegram rate-limits getUpdates", async () => {
    const telegram = fakeTelegram([update(1)], [new TelegramApiError("getUpdates", 429, "Too Many Requests: retry after 3", 3)]);
    const waits: number[] = [];
    await run(telegram, async () => {}, waits);
    expect(waits).toEqual([3000]);
  });
});
