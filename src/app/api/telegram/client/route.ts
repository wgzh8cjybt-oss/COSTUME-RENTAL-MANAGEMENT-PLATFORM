import { timingSafeEqual } from "node:crypto";
import { processClientUpdate } from "@/bots/client/handler";
import { clientBotApi, type TelegramUpdate, webhookSecret } from "@/server/integrations/telegram/bot-api";

export const dynamic = "force-dynamic";

function secretMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Client bot webhook. Telegram signs nothing, so we require the secret token configured with
 * setWebhook (X-Telegram-Bot-Api-Secret-Token). Duplicate deliveries are ignored (update_id).
 */
export async function POST(request: Request): Promise<Response> {
  const token = process.env.TELEGRAM_CLIENT_BOT_TOKEN;
  const api = clientBotApi();
  if (!token || !api) return Response.json({ ok: false, error: "not configured" }, { status: 503 });
  if (!secretMatches(request.headers.get("x-telegram-bot-api-secret-token"), webhookSecret(token))) {
    return Response.json({ ok: false }, { status: 401 });
  }
  const update = (await request.json().catch(() => null)) as TelegramUpdate | null;
  if (!update || typeof update.update_id !== "number") return Response.json({ ok: false }, { status: 400 });
  try {
    await processClientUpdate(update, api);
    return Response.json({ ok: true });
  } catch (error) {
    // 500 → Telegram retries; the dedupe row was rolled back, so the retry is processed.
    console.error("client bot webhook failed", error instanceof Error ? error.message : error);
    return Response.json({ ok: false }, { status: 500 });
  }
}
