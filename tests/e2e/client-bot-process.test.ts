import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { serve } from "bun";
import { afterEach, beforeEach, describe, expect, it } from "../helpers/test-api";
import { resetDb, testDb } from "../helpers/db";
import { createCustomer } from "../helpers/fixtures";
import { enqueueClientNotification } from "../../src/server/services/notifications";
import { startFakeBotApi } from "./fake-bot-api";

// The real runner script, started as a separate process against a fake Bot API and the test database.
// Only obviously fake secrets are used, and the working directory is not the repository, so no real .env is loaded.
const SCRIPT = fileURLToPath(new URL("../../scripts/run-client-bot.ts", import.meta.url));
const TOKEN = "111:fake-token-for-tests";
const SECRET = "fake_webhook_secret_123";
const db = testDb();

const startUpdate = (id: number) => ({
  update_id: id,
  message: { message_id: 1, from: { id: 777, first_name: "Олена" }, chat: { id: 777, type: "private" }, date: 1, text: "/start" },
});

async function waitFor(check: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

function freePort(): number {
  const probe = serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  return port;
}

let fake: ReturnType<typeof startFakeBotApi>;
let child: ChildProcess | null = null;
let output = "";

function startRunner(env: Record<string, string>) {
  output = "";
  child = spawn(process.execPath, ["run", SCRIPT], {
    cwd: tmpdir(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
      CLIENT_BOT_TOKEN: TOKEN,
      TELEGRAM_API_BASE: fake.url,
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => (output += chunk));
  child.stderr?.on("data", (chunk) => (output += chunk));
  return child;
}

const exited = (proc: ChildProcess, ms = 10_000) =>
  new Promise<number | null>((resolve, reject) => {
    if (proc.exitCode !== null) return resolve(proc.exitCode);
    const timer = setTimeout(() => reject(new Error(`process did not exit within ${ms} ms. Output:\n${output}`)), ms);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

describe("client bot runner (separate process, fake Bot API)", () => {
  beforeEach(async () => {
    await resetDb();
    fake = startFakeBotApi(TOKEN);
  });
  afterEach(() => {
    child?.kill("SIGKILL");
    child = null;
    fake.stop();
  });

  it("polling: checks the token, sets commands, answers /start, delivers an outbox message, stops cleanly on SIGTERM", async () => {
    const me = await createCustomer(db, { telegramId: 777 });
    await enqueueClientNotification(db, {
      recipientUserId: me.userId,
      eventType: "rental.cancelled",
      dedupeKey: "e2e:1",
      payload: { number: "R-2026-000001", reason: "Тест" },
    });
    const proc = startRunner({ BOT_MODE: "polling" });
    await waitFor(() => fake.calls.some((c) => c.method === "setChatMenuButton"), "start-up to finish");
    fake.pushUpdate(startUpdate(1));
    await waitFor(() => fake.messages().length >= 2, "two messages (welcome and notification)");

    const texts = fake.messages().map((m) => m.text);
    expect(texts.some((t) => t.includes("Costume Rental"))).toBe(true);
    expect(texts.some((t) => t.includes("R-2026-000001 скасовано"))).toBe(true);
    expect(fake.messages().every((m) => m.chat_id === 777)).toBe(true);
    const methods = fake.calls.map((c) => c.method);
    for (const expected of ["getMe", "deleteWebhook", "setMyCommands", "setChatMenuButton", "getUpdates"]) {
      expect(methods).toContain(expected);
    }
    expect(fake.calls.find((c) => c.method === "setChatMenuButton")!.body.menu_button).toEqual({ type: "commands" });

    proc.kill("SIGTERM");
    expect(await exited(proc)).toBe(0);
  });

  it("shows the Mini App as the menu button only when MINI_APP_URL is set", async () => {
    const proc = startRunner({ BOT_MODE: "polling", MINI_APP_URL: "https://app.example.test/" });
    await waitFor(() => fake.calls.some((c) => c.method === "setChatMenuButton"), "start-up to finish");
    expect(fake.calls.find((c) => c.method === "setChatMenuButton")!.body.menu_button).toEqual({
      type: "web_app",
      text: "Каталог",
      web_app: { url: "https://app.example.test/" },
    });
    proc.kill("SIGTERM");
    expect(await exited(proc)).toBe(0);
  });

  it("webhook: rejects requests without the secret, answers /start, ignores a repeated update, reports health", async () => {
    const port = freePort();
    const proc = startRunner({
      BOT_MODE: "webhook",
      CLIENT_BOT_WEBHOOK_SECRET: SECRET,
      PUBLIC_BASE_URL: "https://bot.example.test",
      PORT: String(port),
    });
    const base = `http://127.0.0.1:${port}`;
    await waitFor(async () => (await fetch(`${base}/healthz`).catch(() => null))?.status === 200, "the webhook server");

    const post = (body: unknown, secret?: string) =>
      fetch(`${base}/telegram/client/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(secret ? { "x-telegram-bot-api-secret-token": secret } : {}) },
        body: JSON.stringify(body),
      });

    expect((await post(startUpdate(5))).status).toBe(401);
    expect((await post(startUpdate(5), "wrong-secret-value-123")).status).toBe(401);
    expect(fake.messages()).toHaveLength(0);

    expect((await post(startUpdate(5), SECRET)).status).toBe(200);
    await waitFor(() => fake.messages().length === 1, "the welcome message");
    expect(fake.messages()[0]!.text).toContain("Costume Rental");

    expect((await post(startUpdate(5), SECRET)).status).toBe(200); // Telegram redelivers: answered 200, handled once
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(fake.messages()).toHaveLength(1);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect(fake.calls.map((c) => c.method)).not.toContain("getUpdates");

    proc.kill("SIGTERM");
    expect(await exited(proc)).toBe(0);
  });

  it("exits with a clear message that names the missing variable and never prints secrets", async () => {
    const proc = startRunner({ CLIENT_BOT_TOKEN: "", DATABASE_URL: "postgres://user:db-password-xyz@localhost:1/db" });
    expect(await exited(proc)).toBe(1);
    expect(output).toContain("CLIENT_BOT_TOKEN");
    expect(output).not.toContain("db-password-xyz");
  });

  it("exits when Telegram does not accept the token, without printing it", async () => {
    const proc = startRunner({ CLIENT_BOT_TOKEN: "222:another-fake-token" });
    expect(await exited(proc)).toBe(1);
    expect(output).toContain("not accepted");
    expect(output).not.toContain("another-fake-token");
  });
});
