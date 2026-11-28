import type { BotCommand, InlineKeyboard, MenuButton, TgMessage, TgUpdate, TgUser } from "./types";

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly errorCode: number | undefined,
    readonly description: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(`Telegram ${method} failed: ${errorCode ?? "no code"} ${description}`);
    this.name = "TelegramApiError";
  }

  /** 403: the user blocked the bot or deleted the chat. */
  get isBlockedByUser(): boolean {
    return this.errorCode === 403;
  }

  /** 429: too many requests; wait retryAfterSeconds. */
  get isRateLimited(): boolean {
    return this.errorCode === 429;
  }
}

export interface TelegramApiOptions {
  token: string;
  /** Override for tests or a self-hosted Bot API server. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface SendMessageExtra {
  parse_mode?: "HTML";
  reply_markup?: InlineKeyboard;
}

/** Thin Bot API client on top of fetch. The token never appears in errors or logs. */
export class TelegramApi {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: TelegramApiOptions) {
    if (!options.token) throw new Error("Telegram bot token is empty");
    this.token = options.token;
    this.baseUrl = (options.baseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  private redact(text: string): string {
    return text.split(this.token).join("<token>");
  }

  async call<T>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/bot${this.token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(params),
        signal: signal ?? AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // The raw error may contain the request URL, which contains the token: do not chain it as `cause`.
      throw new TelegramApiError(method, undefined, `network error: ${this.redact(String(err))}`);
    }

    const raw = await response.text();
    let body: { ok?: boolean; result?: unknown; description?: string; error_code?: number; parameters?: { retry_after?: number } };
    try {
      body = JSON.parse(raw);
    } catch {
      throw new TelegramApiError(method, response.status, `non-JSON response (HTTP ${response.status})`);
    }
    if (!body.ok) {
      throw new TelegramApiError(
        method,
        body.error_code ?? response.status,
        this.redact(String(body.description ?? "unknown error")),
        body.parameters?.retry_after,
      );
    }
    return body.result as T;
  }

  getMe(): Promise<TgUser & { username: string }> {
    return this.call("getMe");
  }

  sendMessage(chatId: number | string, text: string, extra: SendMessageExtra = {}): Promise<TgMessage> {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...extra,
    });
  }

  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<true> {
    return this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
  }

  setWebhook(url: string, options: { secretToken: string; allowedUpdates: string[]; dropPendingUpdates?: boolean }): Promise<true> {
    return this.call("setWebhook", {
      url,
      secret_token: options.secretToken,
      allowed_updates: options.allowedUpdates,
      drop_pending_updates: options.dropPendingUpdates ?? false,
    });
  }

  deleteWebhook(dropPendingUpdates = false): Promise<true> {
    return this.call("deleteWebhook", { drop_pending_updates: dropPendingUpdates });
  }

  setMyCommands(commands: BotCommand[]): Promise<true> {
    return this.call("setMyCommands", { commands });
  }

  /** Without chat_id this sets the default menu button of every private chat with the bot. */
  setChatMenuButton(menuButton: MenuButton): Promise<true> {
    return this.call("setChatMenuButton", { menu_button: menuButton });
  }

  getUpdates(params: { offset?: number; timeout?: number; allowed_updates?: string[] }, signal?: AbortSignal): Promise<TgUpdate[]> {
    return this.call("getUpdates", params, signal);
  }
}
