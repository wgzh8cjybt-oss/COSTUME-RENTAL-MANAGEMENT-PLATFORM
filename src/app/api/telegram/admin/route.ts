import { timingSafeEqual } from "node:crypto";
import { processAdminUpdate } from "@/bots/admin/handler";
import { getStorage } from "@/server/integrations/storage";
import { adminBotApi, type TelegramUpdate, webhookSecret } from "@/server/integrations/telegram/bot-api";

export const dynamic = "force-dynamic";

function secretMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Admin bot webhook. Telegram signs nothing, so we require the secret token configured with
 * setWebhook (X-Telegram-Bot-Api-Secret-Token). Duplicate deliveries are ignored (update_id).
 */
export async function POST(request: Request): Promise<Response> {
  const token = process.env.TELEGRAM_ADMIN_BOT_TOKEN;
  const api = adminBotApi();
  if (!token || !api) return Response.json({ ok: false, error: "not configured" }, { status: 503 });
  if (!secretMatches(request.headers.get("x-telegram-bot-api-secret-token"), webhookSecret(token))) {
    return Response.json({ ok: false }, { status: 401 });
  }
  const update = (await request.json().catch(() => null)) as TelegramUpdate | null;
  if (!update || typeof update.update_id !== "number") return Response.json({ ok: false }, { status: 400 });
  try {
    await processAdminUpdate(update, { api, storage: getStorage() });
    return Response.json({ ok: true });
  } catch (error) {
    // The update is already marked as received: a retry will not repeat the action.
    console.error("admin bot webhook failed", error instanceof Error ? error.message : error);
    return Response.json({ ok: false }, { status: 500 });
  }
}
