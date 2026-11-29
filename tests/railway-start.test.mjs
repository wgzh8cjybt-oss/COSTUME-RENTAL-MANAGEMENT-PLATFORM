// Tests for scripts/railway-start.mjs with Node's built-in runner (no install needed):
//   node --test tests/railway-start.test.mjs
// The launcher is started as a real process against fake `prisma`, `next` and `tsx` binaries.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { missingForBots, resolveEnv } from "../scripts/railway-start.mjs";

const LAUNCHER = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "railway-start.mjs");
const FAKE_TOKEN = "123456:TEST-not-a-real-token";

describe("resolveEnv", () => {
  it("derives the public address from the Railway domain", () => {
    const env = resolveEnv({ RAILWAY_PUBLIC_DOMAIN: "demo.up.railway.app" });
    assert.equal(env.APP_BASE_URL, "https://demo.up.railway.app");
  });

  it("keeps an explicit APP_BASE_URL and drops a trailing slash", () => {
    const env = resolveEnv({ APP_BASE_URL: " https://shop.example/ ", RAILWAY_PUBLIC_DOMAIN: "demo.up.railway.app" });
    assert.equal(env.APP_BASE_URL, "https://shop.example");
  });

  it("derives a stable Telegram-safe webhook secret from the client token", () => {
    const a = resolveEnv({ TELEGRAM_CLIENT_BOT_TOKEN: FAKE_TOKEN }).TELEGRAM_WEBHOOK_SECRET;
    const b = resolveEnv({ TELEGRAM_CLIENT_BOT_TOKEN: `${FAKE_TOKEN}\n` }).TELEGRAM_WEBHOOK_SECRET;
    assert.match(a, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(a, b);
    assert.ok(!a.includes(FAKE_TOKEN));
    assert.notEqual(a, resolveEnv({ TELEGRAM_CLIENT_BOT_TOKEN: "999:OTHER" }).TELEGRAM_WEBHOOK_SECRET);
  });

  it("keeps an explicit secret, trims pasted values and treats empty values as unset", () => {
    const env = resolveEnv({
      TELEGRAM_CLIENT_BOT_TOKEN: ` ${FAKE_TOKEN} `,
      TELEGRAM_WEBHOOK_SECRET: "explicit-secret-123456",
      OWNER_TELEGRAM_ID: " 42 ",
      TELEGRAM_ADMIN_BOT_TOKEN: "   ",
    });
    assert.equal(env.TELEGRAM_CLIENT_BOT_TOKEN, FAKE_TOKEN);
    assert.equal(env.TELEGRAM_WEBHOOK_SECRET, "explicit-secret-123456");
    assert.equal(env.OWNER_TELEGRAM_ID, "42");
    assert.equal("TELEGRAM_ADMIN_BOT_TOKEN" in env, false);
    assert.equal(env.PORT, "3000");
  });

  it("reports what is missing for the bots, by name only", () => {
    assert.equal(missingForBots(resolveEnv({})).length, 2);
    assert.deepEqual(missingForBots(resolveEnv({ TELEGRAM_CLIENT_BOT_TOKEN: FAKE_TOKEN, RAILWAY_PUBLIC_DOMAIN: "d.up.railway.app" })), []);
  });
});

// ---------- process-level tests with fake binaries ----------
let dir;

const FAKE_PRISMA = `#!/usr/bin/env node
const fs = require("node:fs");
console.log("fake prisma " + process.argv.slice(2).join(" "));
fs.writeFileSync("migrated", "1");
process.exit(Number(process.env.FAKE_PRISMA_EXIT || 0));
`;
const FAKE_NEXT = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
if (!fs.existsSync("migrated")) { console.log("next started before migrations"); process.exit(3); }
const port = Number(process.argv[process.argv.indexOf("-p") + 1]);
const server = http.createServer((req, res) => { res.writeHead(req.url === "/api/health" ? 200 : 404); res.end("{}"); });
server.listen(port, "0.0.0.0", () => {
  console.log("fake next listening " + port);
  if (process.env.FAKE_NEXT_EXIT) setTimeout(() => process.exit(2), 300);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;
const FAKE_TSX = `#!/usr/bin/env node
const script = process.argv[2];
if (script === "scripts/worker.ts") {
  console.log("fake worker up");
  if (process.env.FAKE_WORKER_CRASH) process.exit(1);
  setInterval(() => {}, 1000);
  process.on("SIGTERM", () => process.exit(0));
} else if (script === "scripts/telegram-setup.ts") {
  const ok = /^[A-Za-z0-9_-]{16,}$/.test(process.env.TELEGRAM_WEBHOOK_SECRET || "");
  console.log("fake setup base=" + process.env.APP_BASE_URL + " secretOk=" + ok);
} else {
  process.exit(9);
}
`;

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(String(port)));
    });
  });
}

function startLauncher(extraEnv) {
  const child = spawn(process.execPath, [LAUNCHER], {
    cwd: dir,
    env: { PATH: process.env.PATH, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  const waitFor = async (text, ms = 20_000) => {
    const deadline = Date.now() + ms;
    while (!out.includes(text)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for "${text}". Output:\n${out}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  return { child, exited, waitFor, output: () => out };
}

describe("railway-start process", () => {
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "railway-start-"));
    const binDir = join(dir, "node_modules", ".bin");
    mkdirSync(binDir, { recursive: true });
    for (const [name, body] of [["prisma", FAKE_PRISMA], ["next", FAKE_NEXT], ["tsx", FAKE_TSX]]) {
      writeFileSync(join(binDir, name), body);
      chmodSync(join(binDir, name), 0o755);
    }
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const base = async () => ({
    DATABASE_URL: "postgres://user:pass@localhost:5432/db",
    TELEGRAM_CLIENT_BOT_TOKEN: FAKE_TOKEN,
    TELEGRAM_ADMIN_BOT_TOKEN: "654321:TEST-not-real-either",
    OWNER_TELEGRAM_ID: "1",
    RAILWAY_PUBLIC_DOMAIN: "demo.up.railway.app",
    PORT: await freePort(),
  });

  it("migrates, starts web and worker, connects the bots and stops cleanly on SIGTERM", async () => {
    rmSync(join(dir, "migrated"), { force: true });
    const p = startLauncher(await base());
    await p.waitFor("bots are connected");
    const out = p.output();
    assert.ok(out.indexOf("fake prisma migrate deploy") < out.indexOf("fake next listening"));
    assert.match(out, /fake worker up/);
    assert.match(out, /fake setup base=https:\/\/demo\.up\.railway\.app secretOk=true/);
    assert.ok(!out.includes(FAKE_TOKEN), "the token must never be printed");
    p.child.kill("SIGTERM");
    assert.equal(await p.exited, 0);
  });

  it("refuses to start without DATABASE_URL and says what to set", async () => {
    const env = await base();
    delete env.DATABASE_URL;
    const p = startLauncher(env);
    assert.equal(await p.exited, 1);
    assert.match(p.output(), /DATABASE_URL is not set/);
    assert.doesNotMatch(p.output(), /fake next listening/);
  });

  it("does not start the app when migrations fail", async () => {
    const p = startLauncher({ ...(await base()), FAKE_PRISMA_EXIT: "4" });
    assert.equal(await p.exited, 4);
    assert.doesNotMatch(p.output(), /fake next listening/);
  });

  it("keeps running without a public domain and explains how to connect the bots", async () => {
    rmSync(join(dir, "migrated"), { force: true });
    const env = await base();
    delete env.RAILWAY_PUBLIC_DOMAIN;
    const p = startLauncher(env);
    await p.waitFor("bots are not connected yet");
    assert.match(p.output(), /Generate Domain/);
    assert.doesNotMatch(p.output(), /fake setup/);
    p.child.kill("SIGTERM");
    assert.equal(await p.exited, 0);
  });

  it("restarts a crashed worker and exits non-zero when the web app dies", async () => {
    const p1 = startLauncher({ ...(await base()), FAKE_WORKER_CRASH: "1" });
    await p1.waitFor("restarting in 5 s");
    p1.child.kill("SIGTERM");
    assert.equal(await p1.exited, 0);

    const p2 = startLauncher({ ...(await base()), FAKE_NEXT_EXIT: "1" });
    assert.equal(await p2.exited, 2);
    assert.match(p2.output(), /web app exited/);
  });
});
