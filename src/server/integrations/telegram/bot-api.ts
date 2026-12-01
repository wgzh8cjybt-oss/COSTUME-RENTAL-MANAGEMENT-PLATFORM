import { createHmac } from "node:crypto";

/**
 * Minimal Telegram Bot API client (fetch-based, no SDK — D-042). The token is never logged:
 * errors carry only the method name, Telegram's error code and description.
 * The transport is injectable so tests can stand in for api.telegram.org.
 */
export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly errorCode: number,
    readonly description: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(`Telegram ${method} failed: ${errorCode} ${description}`);
    this.name = "TelegramApiError";
  }
  /** User blocked the bot, never started it, or the chat does not exist: do not retry. */
  get isPermanent(): boolean {
    return this.errorCode === 403 || (this.errorCode === 400 && /chat not found|user is deactivated/i.test(this.description));
  }
}

export type InlineButton =
  | { text: string; callback_data: string }
  | { text: string; url: string }
  | { text: string; web_app: { url: string } };

export type ReplyMarkup = { inline_keyboard: InlineButton[][] };
/** Persistent keyboard under the input field (admin bot main menu, «share phone» button). */
export type ReplyKeyboard = {
  keyboard: Array<Array<{ text: string; request_contact?: boolean }>>;
  resize_keyboard: true;
  is_persistent?: boolean;
  one_time_keyboard?: boolean;
};
export type RemoveKeyboard = { remove_keyboard: true };
export type AnyReplyMarkup = ReplyMarkup | ReplyKeyboard | RemoveKeyboard;

/** Update types each bot subscribes to. The client bot also follows group membership (stage 6C). */
export const ADMIN_BOT_UPDATES = ["message", "callback_query"] as const;
export const CLIENT_BOT_UPDATES = ["message", "callback_query", "chat_member", "my_chat_member"] as const;
const botUsernames = new Map<string, string>();

export class TelegramBotApi {
  constructor(
    private readonly token: string,
    private readonly fetchImpl: Fetch = (input, init) => fetch(input, init),
    private readonly baseUrl = "https://api.telegram.org",
  ) {
    if (!/^\d+:[\w-]{10,}$/.test(token)) throw new Error("Malformed Telegram bot token");
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new TelegramApiError(method, 0, error instanceof Error ? error.name : "network error");
    }
    const body = (await res.json().catch(() => null)) as
      | { ok: true; result: T }
      | { ok: false; error_code: number; description: string; parameters?: { retry_after?: number } }
      | null;
    if (!body) throw new TelegramApiError(method, res.status, "invalid response");
    if (!body.ok) throw new TelegramApiError(method, body.error_code, body.description, body.parameters?.retry_after);
    return body.result;
  }

  sendMessage(chatId: number | bigint | string, text: string, extra: { reply_markup?: AnyReplyMarkup; disable_notification?: boolean } = {}) {
    return this.call<{ message_id: number }>("sendMessage", {
      chat_id: chatId.toString(), text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra,
    });
  }

  /** A photo by URL (Telegram downloads it, up to 5 MB) with an HTML caption (up to 1024 characters). */
  sendPhoto(chatId: number | bigint | string, photoUrl: string, caption: string, extra: { reply_markup?: AnyReplyMarkup } = {}) {
    return this.call<{ message_id: number }>("sendPhoto", {
      chat_id: chatId.toString(), photo: photoUrl, caption, parse_mode: "HTML", ...extra,
    });
  }

  editMessageText(chatId: number | bigint, messageId: number, text: string, replyMarkup?: ReplyMarkup) {
    return this.call<unknown>("editMessageText", {
      chat_id: chatId.toString(), message_id: messageId, text, parse_mode: "HTML",
      link_preview_options: { is_disabled: true }, ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  deleteMessage(chatId: number | bigint, messageId: number) {
    return this.call<boolean>("deleteMessage", { chat_id: chatId.toString(), message_id: messageId });
  }

  getFile(fileId: string) {
    return this.call<{ file_id: string; file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
  }

  /** Downloads a file obtained via getFile (bot files are up to 20 MB). */
  async downloadFile(filePath: string): Promise<Uint8Array> {
    const res = await this.fetchImpl(`${this.baseUrl}/file/bot${this.token}/${filePath}`, { method: "GET", signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new TelegramApiError("downloadFile", res.status, "download failed");
    return new Uint8Array(await res.arrayBuffer());
  }

  answerCallbackQuery(id: string, text?: string) {
    return this.call<boolean>("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });
  }

  getMe() {
    return this.call<{ id: number; username: string; first_name: string }>("getMe");
  }

  /** Bot username for t.me deep links; asked once per process and token. */
  async getUsername(): Promise<string> {
    const cached = botUsernames.get(this.token);
    if (cached) return cached;
    const me = await this.getMe();
    botUsernames.set(this.token, me.username);
    return me.username;
  }

  setWebhook(url: string, secretToken: string, allowedUpdates: readonly string[] = ADMIN_BOT_UPDATES) {
    return this.call<boolean>("setWebhook", {
      url, secret_token: secretToken, allowed_updates: allowedUpdates, drop_pending_updates: false,
    });
  }

  deleteWebhook() {
    return this.call<boolean>("deleteWebhook", { drop_pending_updates: false });
  }

  getUpdates(offset: number, timeoutSeconds: number, allowedUpdates: readonly string[] = ADMIN_BOT_UPDATES) {
    return this.call<TelegramUpdate[]>("getUpdates", { offset, timeout: timeoutSeconds, allowed_updates: allowedUpdates });
  }

  setMyCommands(commands: Array<{ command: string; description: string }>, languageCode?: string) {
    return this.call<boolean>("setMyCommands", { commands, ...(languageCode ? { language_code: languageCode } : {}) });
  }

  setChatMenuButton(text: string, url: string) {
    return this.call<boolean>("setChatMenuButton", { menu_button: { type: "web_app", text, web_app: { url } } });
  }
}

/** Subset of Telegram Update we handle. */
export type TelegramUser = { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string; language_code?: string };
export type TelegramChat = { id: number; type: string; title?: string };
export type ChatMember = { status: string; user: TelegramUser; is_member?: boolean };
/** chat_member / my_chat_member: someone's (or the bot's own) status in a chat changed. */
export type ChatMemberUpdated = { chat: TelegramChat; from: TelegramUser; date: number; old_chat_member: ChatMember; new_chat_member: ChatMember };
export type TelegramUpdate = {
  update_id: number;
  chat_member?: ChatMemberUpdated;
  my_chat_member?: ChatMemberUpdated;
  message?: {
    message_id: number;
    from?: TelegramUser;
    chat: TelegramChat;
    /** Service messages in groups (stage 6C). */
    new_chat_members?: TelegramUser[];
    left_chat_member?: TelegramUser;
    /** «Share phone» button result; user_id is set when it is the sender's own contact. */
    contact?: { phone_number: string; first_name?: string; last_name?: string; user_id?: number };
    text?: string;
    caption?: string;
    photo?: Array<{ file_id: string; width: number; height: number; file_size?: number }>;
    document?: { file_id: string; mime_type?: string; file_size?: number };
    sticker?: unknown;
  };
  callback_query?: {
    id: string;
    from: TelegramUser;
    data?: string;
    message?: { message_id: number; chat: { id: number; type: string } };
  };
};

export function clientBotApi(fetchImpl?: Fetch): TelegramBotApi | null {
  const token = process.env.TELEGRAM_CLIENT_BOT_TOKEN;
  return token ? new TelegramBotApi(token, fetchImpl) : null;
}

export function adminBotApi(fetchImpl?: Fetch): TelegramBotApi | null {
  const token = process.env.TELEGRAM_ADMIN_BOT_TOKEN;
  return token ? new TelegramBotApi(token, fetchImpl) : null;
}

/**
 * Secret for the X-Telegram-Bot-Api-Secret-Token header: TELEGRAM_WEBHOOK_SECRET if set,
 * otherwise derived from the bot token (HMAC) — nothing extra to configure (D-055).
 */
export function webhookSecret(botToken: string): string {
  const explicit = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (explicit) return explicit;
  return createHmac("sha256", botToken).update("telegram-webhook-secret").digest("hex").slice(0, 48);
}

/** Escapes user/DB values for parse_mode=HTML. */
export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
