import { describe, expect, it } from "../helpers/test-api";
import { TelegramApi, TelegramApiError } from "../../src/server/telegram/bot-api";

const TOKEN = "123456:TEST-TOKEN-not-a-real-one";

function apiWith(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return handler(String(url), init);
  }) as unknown as typeof fetch;
  return { api: new TelegramApi({ token: TOKEN, fetchImpl, baseUrl: "https://tg.test" }), calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("TelegramApi", () => {
  it("posts JSON to /bot<token>/<method> and returns result", async () => {
    const { api, calls } = apiWith(() => json({ ok: true, result: { message_id: 7, chat: { id: 1, type: "private" }, date: 1 } }));
    const message = await api.sendMessage(42, "hi", { parse_mode: "HTML" });
    expect(message.message_id).toBe(7);
    expect(calls[0]!.url).toBe(`https://tg.test/bot${TOKEN}/sendMessage`);
    expect(calls[0]!.body).toMatchObject({ chat_id: 42, text: "hi", parse_mode: "HTML", link_preview_options: { is_disabled: true } });
  });

  it("maps Telegram errors: blocked by user, rate limited with retry_after", async () => {
    const blocked = apiWith(() => json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, 403));
    const err403 = await blocked.api.sendMessage(1, "x").catch((e) => e);
    expect(err403).toBeInstanceOf(TelegramApiError);
    expect(err403.isBlockedByUser).toBe(true);

    const limited = apiWith(() => json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } }, 429));
    const err429 = await limited.api.sendMessage(1, "x").catch((e) => e);
    expect(err429.isRateLimited).toBe(true);
    expect(err429.retryAfterSeconds).toBe(7);
  });

  it("never leaks the token through network errors", async () => {
    const { api } = apiWith(() => {
      throw new Error(`connect ECONNREFUSED https://tg.test/bot${TOKEN}/getMe`);
    });
    const err = await api.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(TelegramApiError);
    expect(String(err.message)).not.toContain(TOKEN);
    expect(String(err.message)).toContain("<token>");
    expect(err.cause).toBeUndefined();
  });

  it("reports a non-JSON response without crashing", async () => {
    const { api } = apiWith(() => new Response("<html>bad gateway</html>", { status: 502 }));
    const err = await api.getMe().catch((e) => e);
    expect(err).toBeInstanceOf(TelegramApiError);
    expect(err.errorCode).toBe(502);
  });

  it("refuses an empty token", () => {
    expect(() => new TelegramApi({ token: "" })).toThrow();
  });
});
