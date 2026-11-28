export const CLIENT_WEBHOOK_PATH = "/telegram/client/webhook";

export type BotMode = "polling" | "webhook";

export interface ClientBotConfig {
  databaseUrl: string;
  botToken: string;
  mode: BotMode;
  /** Webhook mode only. */
  webhookSecret: string | null;
  publicBaseUrl: string | null;
  miniAppUrl: string | null;
  port: number;
  /** A fake or self-hosted Bot API server for tests; null means api.telegram.org. */
  telegramApiBase: string | null;
}

/** Bad configuration. The message names variables only, never their values, because they may be secrets. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
  }
}

const isHttpsUrl = (value: string) => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

/** Reads and checks the environment of the client bot process. Everything secret comes from `.env` or the server. */
export function loadClientBotConfig(env: Record<string, string | undefined>): ClientBotConfig {
  const problems: string[] = [];
  const get = (name: string) => env[name]?.trim() || undefined;

  const databaseUrl = get("DATABASE_URL");
  if (!databaseUrl) problems.push("DATABASE_URL is not set");
  else if (!/^postgres(ql)?:\/\//.test(databaseUrl)) problems.push("DATABASE_URL must start with postgres:// or postgresql://");

  const botToken = get("CLIENT_BOT_TOKEN");
  if (!botToken) problems.push("CLIENT_BOT_TOKEN is not set (create the bot in @BotFather and put the token only in .env)");
  else if (!/^\S+:\S+$/.test(botToken)) problems.push("CLIENT_BOT_TOKEN does not look like a Telegram bot token");

  const modeRaw = get("BOT_MODE") ?? "polling";
  if (modeRaw !== "polling" && modeRaw !== "webhook") problems.push('BOT_MODE must be "polling" or "webhook"');
  const mode: BotMode = modeRaw === "webhook" ? "webhook" : "polling";

  const webhookSecret = get("CLIENT_BOT_WEBHOOK_SECRET") ?? null;
  const publicBaseUrl = get("PUBLIC_BASE_URL")?.replace(/\/+$/, "") ?? null;
  if (mode === "webhook") {
    if (!webhookSecret) problems.push("CLIENT_BOT_WEBHOOK_SECRET is not set (webhook mode)");
    else if (!/^[A-Za-z0-9_-]{16,256}$/.test(webhookSecret)) {
      problems.push("CLIENT_BOT_WEBHOOK_SECRET must be 16-256 characters: letters, digits, _ and -");
    }
    if (!publicBaseUrl) problems.push("PUBLIC_BASE_URL is not set (webhook mode)");
    else if (!isHttpsUrl(publicBaseUrl)) problems.push("PUBLIC_BASE_URL must be an https:// address (Telegram requires HTTPS)");
  }

  const miniAppUrl = get("MINI_APP_URL") ?? null;
  if (miniAppUrl && !isHttpsUrl(miniAppUrl)) problems.push("MINI_APP_URL must be an https:// address (Telegram requires HTTPS)");

  const portRaw = get("PORT");
  const port = portRaw === undefined ? 3000 : Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT must be a number from 1 to 65535");

  const telegramApiBase = get("TELEGRAM_API_BASE") ?? null;

  if (problems.length > 0) throw new ConfigError(problems);
  return {
    databaseUrl: databaseUrl!,
    botToken: botToken!,
    mode,
    webhookSecret,
    publicBaseUrl,
    miniAppUrl,
    port,
    telegramApiBase,
  };
}
