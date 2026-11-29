import "dotenv/config";
import { hostname } from "node:os";
import { enqueueReturnReminders, expireUnpaidHolds, markOverdueBookings } from "@/server/services/booking";
import { claimJobs, completeJob, failJob, jobHandlers } from "@/server/jobs/queue";
import { sendAdminNotifications, sendClientNotifications } from "@/server/jobs/notification-sender";
import { adminBotApi, clientBotApi } from "@/server/integrations/telegram/bot-api";

/**
 * Background worker (same codebase as the app):
 * - every 5 s: send queued notifications through the client and admin bots;
 * - every 60 s: expire unpaid holds, mark overdue rentals, queue return reminders, run jobs.
 * Without TELEGRAM_CLIENT_BOT_TOKEN notifications simply stay queued (nothing is faked).
 */
const WORKER_ID = `${hostname()}:${process.pid}`;
const FAST_MS = 5_000;
const SLOW_EVERY = 12;
let stopping = false;

async function slowTick() {
  const expired = await expireUnpaidHolds();
  const overdue = await markOverdueBookings();
  const reminders = await enqueueReturnReminders();
  const jobs = await claimJobs(WORKER_ID, 20);
  for (const job of jobs) {
    const handler = jobHandlers.get(job.type);
    if (!handler) {
      await failJob(job, `No handler for job type ${job.type}`);
      continue;
    }
    try {
      await handler(job.payload);
      await completeJob(job.id);
    } catch (error) {
      await failJob(job, error instanceof Error ? error.message : String(error));
    }
  }
  if (expired.length || overdue.length || reminders || jobs.length) {
    console.log(JSON.stringify({ at: new Date().toISOString(), expired: expired.length, overdue: overdue.length, reminders, jobs: jobs.length }));
  }
}

async function main() {
  process.on("SIGTERM", () => (stopping = true));
  process.on("SIGINT", () => (stopping = true));
  const api = clientBotApi();
  const adminApi = adminBotApi();
  if (!api) console.warn("TELEGRAM_CLIENT_BOT_TOKEN is not set: customer notifications stay queued.");
  if (!adminApi) console.warn("TELEGRAM_ADMIN_BOT_TOKEN is not set: staff notifications stay queued.");
  for (let tick = 0; !stopping; tick++) {
    try {
      if (tick % SLOW_EVERY === 0) await slowTick();
      if (api) {
        const r = await sendClientNotifications(api);
        if (r.sent || r.failed || r.retried) console.log(JSON.stringify({ at: new Date().toISOString(), notifications: r }));
      }
      if (adminApi) {
        const r = await sendAdminNotifications(adminApi);
        if (r.sent || r.failed || r.retried) console.log(JSON.stringify({ at: new Date().toISOString(), staffNotifications: r }));
      }
    } catch (error) {
      console.error("worker tick failed", error instanceof Error ? error.message : error);
    }
    await new Promise((r) => setTimeout(r, FAST_MS));
  }
}

void main();
