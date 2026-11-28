import { describe, expect, it } from "../helpers/test-api";
import { ConfigError, loadClientBotConfig } from "../../src/server/config";

// Obviously fake values only.
const base = { DATABASE_URL: "postgres://user:pass@localhost:5432/db", CLIENT_BOT_TOKEN: "111:fake-token-for-tests" };
const webhook = {
  ...base,
  BOT_MODE: "webhook",
  CLIENT_BOT_WEBHOOK_SECRET: "fake_webhook_secret_123",
  PUBLIC_BASE_URL: "https://bot.example.test/",
};

function problemsOf(env: Record<string, string | undefined>): { problems: string[]; message: string } {
  try {
    loadClientBotConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return { problems: err.problems, message: err.message };
    throw err;
  }
  throw new Error("expected ConfigError");
}

describe("client bot configuration", () => {
  it("accepts a minimal polling setup and fills in defaults", () => {
    expect(loadClientBotConfig(base)).toEqual({
      databaseUrl: base.DATABASE_URL,
      botToken: base.CLIENT_BOT_TOKEN,
      mode: "polling",
      webhookSecret: null,
      publicBaseUrl: null,
      miniAppUrl: null,
      port: 3000,
      telegramApiBase: null,
    });
  });

  it("accepts a webhook setup and trims the trailing slash of the public address", () => {
    const config = loadClientBotConfig({ ...webhook, MINI_APP_URL: "https://app.example.test/", PORT: "8080" });
    expect(config).toMatchObject({ mode: "webhook", publicBaseUrl: "https://bot.example.test", miniAppUrl: "https://app.example.test/", port: 8080 });
  });

  it("names every missing variable at once", () => {
    const { problems } = problemsOf({});
    expect(problems.join("\n")).toContain("DATABASE_URL");
    expect(problems.join("\n")).toContain("CLIENT_BOT_TOKEN");
  });

  it("webhook mode needs a strong secret and an https address", () => {
    expect(problemsOf({ ...base, BOT_MODE: "webhook" }).problems.join("\n")).toContain("CLIENT_BOT_WEBHOOK_SECRET");
    expect(problemsOf({ ...webhook, CLIENT_BOT_WEBHOOK_SECRET: "short" }).problems.join("\n")).toContain("16-256");
    expect(problemsOf({ ...webhook, PUBLIC_BASE_URL: "http://bot.example.test" }).problems.join("\n")).toContain("https");
  });

  it("the Mini App address must be https because Telegram requires it", () => {
    expect(problemsOf({ ...base, MINI_APP_URL: "http://app.example.test" }).problems.join("\n")).toContain("MINI_APP_URL");
  });

  it("rejects a bad mode and a bad port", () => {
    expect(problemsOf({ ...base, BOT_MODE: "carrier-pigeon" }).problems.join("\n")).toContain("BOT_MODE");
    expect(problemsOf({ ...base, PORT: "99999" }).problems.join("\n")).toContain("PORT");
  });

  it("error messages never contain the values that were wrong", () => {
    const { message } = problemsOf({
      DATABASE_URL: "mysql://secret-user:secret-pass@host/db",
      CLIENT_BOT_TOKEN: "bad token with spaces",
      BOT_MODE: "webhook",
      CLIENT_BOT_WEBHOOK_SECRET: "bad secret!",
      PUBLIC_BASE_URL: "http://leaky.example.test",
      MINI_APP_URL: "http://also-leaky.example.test",
    });
    for (const leaked of ["secret-user", "secret-pass", "bad token", "bad secret", "leaky.example"]) {
      expect(message).not.toContain(leaked);
    }
  });
});
