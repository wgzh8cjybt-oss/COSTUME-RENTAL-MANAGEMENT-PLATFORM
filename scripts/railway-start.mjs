// Production entrypoint for one container (Railway or any Docker host). Plain Node, no dependencies.
//   1. Apply database migrations (`prisma migrate deploy`). Fails fast with a clear message.
//   2. Start the web app (Next.js: Mini App, API, bot webhooks) and the background worker.
//      The worker is restarted with backoff if it crashes; if the web app exits, the container exits.
//   3. As soon as the web app answers, register both bots: webhooks, commands, Mini App menu button.
// Derived settings, so the owner does not have to generate anything by hand:
//   APP_BASE_URL            <- https://$RAILWAY_PUBLIC_DOMAIN when not set explicitly
//   TELEGRAM_WEBHOOK_SECRET <- HMAC-SHA256 of the client bot token when not set explicitly
// Secrets are never printed: logs name variables, never their values.
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const TRIMMED = [
  "DATABASE_URL",
  "TELEGRAM_CLIENT_BOT_TOKEN",
  "TELEGRAM_ADMIN_BOT_TOKEN",
  "TELEGRAM_WEBHOOK_SECRET",
  "OWNER_TELEGRAM_ID",
  "APP_BASE_URL",
  "PORT",
];

/** Returns the environment for the child processes (input is not modified). */
export function resolveEnv(input) {
  const env = { ...input };
  // Values pasted on a phone often carry spaces or a line break; an empty value counts as unset.
  for (const key of TRIMMED) {
    const value = env[key]?.trim();
    if (value) env[key] = value;
    else delete env[key];
  }
  if (!env.APP_BASE_URL && env.RAILWAY_PUBLIC_DOMAIN?.trim()) {
    env.APP_BASE_URL = `https://${env.RAILWAY_PUBLIC_DOMAIN.trim()}`;
  }
  if (env.APP_BASE_URL) env.APP_BASE_URL = env.APP_BASE_URL.replace(/\/+$/, "");
  if (!env.TELEGRAM_WEBHOOK_SECRET && env.TELEGRAM_CLIENT_BOT_TOKEN) {
    // 43 characters of [A-Za-z0-9_-]: valid for Telegram's secret_token. Stable while the token is the same.
    env.TELEGRAM_WEBHOOK_SECRET = createHmac("sha256", env.TELEGRAM_CLIENT_BOT_TOKEN)
      .update("telegram-webhook-secret:v1")
      .digest("base64url");
  }
  env.PORT = env.PORT || "3000";
  return env;
}

/** What is still missing before the bots can be connected (names only). */
export function missingForBots(env) {
  const missing = [];
  if (!env.TELEGRAM_CLIENT_BOT_TOKEN) missing.push("TELEGRAM_CLIENT_BOT_TOKEN");
  if (!env.APP_BASE_URL?.startsWith("https://")) {
    missing.push("a public HTTPS address (Railway: Settings -> Networking -> Generate Domain)");
  }
  return missing;
}

const log = (message) => console.log(`[start] ${message}`);
const bin = (name) => join(process.cwd(), "node_modules", ".bin", name);

function run(name, command, args, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: "inherit" });
    child.on("error", (error) => {
      log(`${name} could not start: ${error.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

async function waitForWeb(port, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      // Any HTTP answer means the server listens; /api/health also reports the database state.
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3_000) });
      return response.status;
    } catch {
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  return null;
}

async function main() {
  const env = resolveEnv(process.env);
  const children = new Set();
  let stopping = false;
  let exitCode = 0;

  // Non-zero exit makes Railway restart the container (restart policy "on failure").
  const stopAll = (code) => {
    stopping = true;
    exitCode = code;
    for (const child of children) child.kill("SIGTERM");
    setTimeout(() => process.exit(exitCode), 10_000).unref();
    if (children.size === 0) process.exit(exitCode);
  };
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      if (stopping) return;
      log(`${signal} received, stopping`);
      stopAll(0);
    });
  }
  const track = (child, onExit) => {
    children.add(child);
    child.on("exit", (code, signal) => {
      children.delete(child);
      if (stopping) {
        if (children.size === 0) process.exit(exitCode);
        return;
      }
      onExit(code, signal);
    });
    return child;
  };

  // 1. Database
  if (!env.DATABASE_URL) {
    log("DATABASE_URL is not set. Railway: Variables -> DATABASE_URL = ${{Postgres.DATABASE_URL}}");
    process.exit(1);
  }
  log("applying database migrations");
  const migrated = await run("migrations", bin("prisma"), ["migrate", "deploy"], env);
  if (migrated !== 0) {
    log("database migrations failed (see the lines above); not starting the app");
    process.exit(migrated || 1);
  }

  // 2. Web app and worker
  log(`starting the web app on port ${env.PORT}`);
  // The worker and the bot setup run as separate processes here, so the web app must not start them too.
  const webEnv = { ...env, RUN_WORKER: "false", TELEGRAM_SETUP_ON_START: "false" };
  track(spawn(bin("next"), ["start", "-p", env.PORT, "-H", "0.0.0.0"], { env: webEnv, stdio: "inherit" }), (code, signal) => {
    log(`web app exited (${signal ?? code}); stopping the container`);
    stopAll(code || 1);
  });

  let delay = 5_000;
  const startWorker = () => {
    const startedAt = Date.now();
    log("starting the worker");
    track(spawn(bin("tsx"), ["scripts/worker.ts"], { env, stdio: "inherit" }), (code, signal) => {
      if (Date.now() - startedAt > 60_000) delay = 5_000;
      log(`worker exited (${signal ?? code}); restarting in ${delay / 1000} s`);
      setTimeout(() => !stopping && startWorker(), delay);
      delay = Math.min(delay * 2, 60_000);
    });
  };
  startWorker();

  // 3. Bots
  const status = await waitForWeb(env.PORT);
  if (status === null) log("the web app did not answer within 2 minutes");
  else log(status === 200 ? "web app is up, database is reachable" : `web app is up, health check answered ${status}`);
  if (!env.OWNER_TELEGRAM_ID) log("OWNER_TELEGRAM_ID is not set: the owner cannot open the admin bot yet");
  if (!env.TELEGRAM_ADMIN_BOT_TOKEN) log("TELEGRAM_ADMIN_BOT_TOKEN is not set: the admin bot is not connected");
  const missing = missingForBots(env);
  if (missing.length > 0) {
    log(`bots are not connected yet, missing: ${missing.join("; ")}`);
    return;
  }
  const setup = await run("bot setup", bin("tsx"), ["scripts/telegram-setup.ts"], env);
  log(setup === 0 ? "bots are connected: webhooks, commands and the Mini App button are set" : "bot setup failed (see the line above); the app keeps running");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    log(`unexpected error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
