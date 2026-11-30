import { json, route } from "@/server/http";
import { handleMonobankWebhook } from "@/server/services/payments";

export const dynamic = "force-dynamic";

/**
 * monobank acquiring webhook (D-064): the raw body is verified with the X-Sign header (ECDSA) before
 * anything is read. monobank retries up to 3 times until it gets HTTP 200.
 */
export const POST = route(async (request: Request) => {
  const raw = await request.text();
  const result = await handleMonobankWebhook(raw, request.headers.get("x-sign"));
  return json({ ok: true, applied: result.applied });
});
