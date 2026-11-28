import { serve } from "bun";

export interface FakeCall {
  method: string;
  body: any;
}

/**
 * A local stand-in for api.telegram.org (the sandbox cannot reach the real one). It speaks just enough of the Bot API
 * for the bot runner: getMe, getUpdates with Telegram's "unconfirmed updates come back" behaviour, sendMessage, and
 * an ok answer for everything else. Requests with another token get the same 401 as the real API.
 */
export function startFakeBotApi(expectedToken: string) {
  const calls: FakeCall[] = [];
  let updates: any[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const server = serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const match = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(request.url).pathname);
      if (!match) return new Response("not found", { status: 404 });
      const [, token, method] = match as unknown as [string, string, string];
      if (token !== expectedToken) return json({ ok: false, error_code: 401, description: "Unauthorized" }, 401);
      const body = (await request.json().catch(() => ({}))) as any;
      calls.push({ method, body });
      switch (method) {
        case "getMe":
          return json({ ok: true, result: { id: 1, is_bot: true, first_name: "Fake", username: "fake_bot" } });
        case "getUpdates":
          if (typeof body.offset === "number") updates = updates.filter((u) => u.update_id >= body.offset);
          if (updates.length === 0) await new Promise((resolve) => setTimeout(resolve, 300));
          return json({ ok: true, result: updates.slice() });
        case "sendMessage":
          return json({ ok: true, result: { message_id: calls.length, date: 1, chat: { id: body.chat_id, type: "private" } } });
        default:
          return json({ ok: true, result: true });
      }
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    pushUpdate: (update: unknown) => void updates.push(update),
    messages: () => calls.filter((c) => c.method === "sendMessage").map((c) => c.body as { chat_id: number; text: string }),
    stop: () => server.stop(true),
  };
}
