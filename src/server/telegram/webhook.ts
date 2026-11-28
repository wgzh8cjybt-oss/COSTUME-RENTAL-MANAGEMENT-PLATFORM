import { timingSafeEqual } from "node:crypto";
import type { Db } from "../db/types";
import type { BotName } from "../services/telegram-updates";
import { consoleLogger, dispatchUpdate, type Logger } from "./dispatch";
import type { TgUpdate } from "./types";

export interface WebhookOptions {
  /** The secret_token given to setWebhook; Telegram echoes it in X-Telegram-Bot-Api-Secret-Token. */
  secretToken: string;
  db: Db;
  bot: BotName;
  handle: (update: TgUpdate) => Promise<void>;
  maxBodyBytes?: number;
  logger?: Logger;
}

function secretMatches(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const reply = (status: number, body: Record<string, unknown> = {}) =>
  new Response(JSON.stringify({ ok: status === 200, ...body }), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * A web-standard (Request) => Response handler, so it can be mounted in a Next.js route (`export const POST = ...`)
 * or served by any runtime. Order matters: authenticate first, parse second, deduplicate third, handle last.
 * Update contents (personal data) are never logged.
 */
export function createWebhookHandler(options: WebhookOptions): (request: Request) => Promise<Response> {
  if (options.secretToken.length < 16) throw new Error("Webhook secret token must be at least 16 characters");
  const logger = options.logger ?? consoleLogger;
  const maxBytes = options.maxBodyBytes ?? 1_000_000;

  return async (request) => {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });

    const given = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
    if (!secretMatches(given, options.secretToken)) {
      logger.warn("webhook rejected: bad secret token", { bot: options.bot });
      return reply(401);
    }

    if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return reply(413);
    const raw = await request.text();
    if (raw.length > maxBytes) return reply(413);

    let update: TgUpdate;
    try {
      update = JSON.parse(raw) as TgUpdate;
    } catch {
      return reply(400, { error: "invalid JSON" });
    }
    if (!update || typeof update !== "object" || !Number.isSafeInteger(update.update_id)) {
      return reply(400, { error: "missing update_id" });
    }

    try {
      const outcome = await dispatchUpdate({ db: options.db, bot: options.bot, update, handle: options.handle });
      return reply(200, outcome === "duplicate" ? { duplicate: true } : {});
    } catch (err) {
      logger.error("update handling failed", {
        bot: options.bot,
        updateId: update.update_id,
        error: err instanceof Error ? err.message : String(err),
      });
      return reply(500);
    }
  };
}
