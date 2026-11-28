import { TelegramBotApi } from "@/server/integrations/telegram/bot-api";

export type Call = { method: string; body: Record<string, unknown> };

/** Test double of api.telegram.org: records calls, scripted responses, serves file downloads. */
export function fakeTelegram(respond: (call: Call) => unknown = () => ({ ok: true, result: { message_id: 1 } })) {
  const calls: Call[] = [];
  const api = new TelegramBotApi("123456:TEST-token-abcdef", async (url, init) => {
    if (url.includes("/file/bot")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), { status: 200 });
    const call = { method: url.split("/").pop()!, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    calls.push(call);
    const r = call.method === "getFile" ? { ok: true, result: { file_id: "f", file_path: "photos/file_1.jpg" } } : respond(call);
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r), { status: 200, headers: { "content-type": "application/json" } });
  });
  const texts = () => calls.filter((c) => c.method === "sendMessage" || c.method === "editMessageText").map((c) => String(c.body.text));
  const buttons = () =>
    calls
      .filter((c) => c.body.reply_markup)
      .flatMap((c) => ((c.body.reply_markup as { inline_keyboard?: Array<Array<{ callback_data?: string }>> }).inline_keyboard ?? []).flat())
      .map((b) => b.callback_data ?? "");
  return { api, calls, texts, lastText: () => texts().at(-1) ?? "", buttons, reset: () => (calls.length = 0) };
}
