import { beforeEach, describe, expect, it } from "../helpers/test-api";
import { resetDb, testDb } from "../helpers/db";
import { createWebhookHandler } from "../../src/server/telegram/webhook";
import type { Logger } from "../../src/server/telegram/dispatch";
import type { TgUpdate } from "../../src/server/telegram/types";

const db = testDb();
const SECRET = "test-webhook-secret-0123456789";
const quiet: Logger = { info() {}, warn() {}, error() {} };

function setup(handle: (u: TgUpdate) => Promise<void>) {
  const seen: number[] = [];
  const wrapped = async (u: TgUpdate) => {
    seen.push(u.update_id);
    await handle(u);
  };
  const handler = createWebhookHandler({ secretToken: SECRET, db, bot: "client", handle: wrapped, logger: quiet });
  return { handler, seen };
}

const post = (body: unknown, secret: string | null = SECRET) =>
  new Request("https://example.test/api/telegram/client", {
    method: "POST",
    headers: { "content-type": "application/json", ...(secret === null ? {} : { "x-telegram-bot-api-secret-token": secret }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const rowOf = async (updateId: number) =>
  (await db.query<{ status: string; attempts: number }>(
    "SELECT status::text AS status, attempts FROM telegram_updates WHERE bot = 'client' AND update_id = $1::bigint",
    [updateId],
  ))[0];

describe("client webhook", () => {
  beforeEach(resetDb);

  it("rejects non-POST, missing secret and wrong secret without calling the handler (unauthorized caller)", async () => {
    const { handler, seen } = setup(async () => {});
    expect((await handler(new Request("https://x.test/", { method: "GET" }))).status).toBe(405);
    expect((await handler(post({ update_id: 1 }, null))).status).toBe(401);
    expect((await handler(post({ update_id: 1 }, "wrong-secret-0123456789"))).status).toBe(401);
    expect((await handler(post({ update_id: 1 }, SECRET.slice(0, -1)))).status).toBe(401);
    expect(seen).toEqual([]);
    expect(await rowOf(1)).toBeUndefined();
  });

  it("rejects malformed bodies", async () => {
    const { handler, seen } = setup(async () => {});
    expect((await handler(post("{not json"))).status).toBe(400);
    expect((await handler(post({ no_update_id: true }))).status).toBe(400);
    expect((await handler(post({ update_id: "7" }))).status).toBe(400);
    expect((await handler(post("x".repeat(2_000_000)))).status).toBe(413);
    expect(seen).toEqual([]);
  });

  it("processes an update once and treats a redelivery as a duplicate", async () => {
    const { handler, seen } = setup(async () => {});
    const first = await handler(post({ update_id: 5_000_000_123 }));
    const second = await handler(post({ update_id: 5_000_000_123 }));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ duplicate: true });
    expect(seen).toEqual([5_000_000_123]);
    expect(await rowOf(5_000_000_123)).toMatchObject({ status: "DONE", attempts: 1 });
  });

  it("runs the handler exactly once when the same update arrives 15 times at the same moment", async () => {
    const { handler, seen } = setup(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });
    const responses = await Promise.all(Array.from({ length: 15 }, () => handler(post({ update_id: 42 }))));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(seen).toEqual([42]);
  });

  it("answers 500 when the handler fails, lets Telegram redeliver, and then succeeds", async () => {
    let fail = true;
    const { handler, seen } = setup(async () => {
      if (fail) throw new Error("boom");
    });
    expect((await handler(post({ update_id: 9 }))).status).toBe(500);
    expect(await rowOf(9)).toMatchObject({ status: "FAILED", attempts: 1 });
    fail = false;
    expect((await handler(post({ update_id: 9 }))).status).toBe(200);
    expect(await rowOf(9)).toMatchObject({ status: "DONE", attempts: 2 });
    expect(seen).toEqual([9, 9]);
  });

  it("gives up on a poison update after 5 attempts and stops Telegram retries with 200", async () => {
    const { handler, seen } = setup(async () => {
      throw new Error("always fails");
    });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await handler(post({ update_id: 77 }))).status);
    expect(statuses).toEqual([500, 500, 500, 500, 500, 200, 200]);
    expect(seen.length).toBe(5);
  });

  it("takes over an update whose processing lease expired (the process died mid-update)", async () => {
    await db.query(
      "INSERT INTO telegram_updates (bot, update_id, status, locked_until) VALUES ('client', 11, 'PROCESSING', now() - interval '1 minute')",
    );
    const { handler, seen } = setup(async () => {});
    expect((await handler(post({ update_id: 11 }))).status).toBe(200);
    expect(seen).toEqual([11]);
    expect(await rowOf(11)).toMatchObject({ status: "DONE", attempts: 2 });
  });

  it("does not take over an update that another worker is still processing", async () => {
    await db.query(
      "INSERT INTO telegram_updates (bot, update_id, status, locked_until) VALUES ('client', 12, 'PROCESSING', now() + interval '1 minute')",
    );
    const { handler, seen } = setup(async () => {});
    expect((await handler(post({ update_id: 12 }))).status).toBe(200);
    expect(seen).toEqual([]);
  });

  it("refuses to start with a short secret", () => {
    expect(() => createWebhookHandler({ secretToken: "short", db, bot: "client", handle: async () => {} })).toThrow();
  });
});
