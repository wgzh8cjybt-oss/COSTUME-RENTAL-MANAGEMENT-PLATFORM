import { hostname } from "node:os";
import { enqueueReturnReminders, expireUnpaidHolds, markOverdueBookings } from "@/server/services/booking";
import { adminBotApi, clientBotApi } from "@/server/integrations/telegram/bot-api";
import { sendAdminNotifications, sendClientNotifications } from "./notification-sender";
import { claimJobs, completeJob, failJob, jobHandlers } from "./queue";

/**
 * Background work (one loop per process):
 * - every 5 s: send queued notifications through the client and admin bots;
 * - every 60 s: expire unpaid holds, mark overdue rentals, queue return reminders, run jobs.
 * Without bot tokens notifications simply stay queued (nothing is faked).
 * Runs either inside the web app (single Railway service, D-055) or as `npm run worker`.
 * All steps are safe with several processes (row locks / SKIP LOCKED / dedupe keys).
 */
const WORKER_ID = `${hostname()}:${process.pid}`;
const FAST_MS = 5_000;
const SLOW_EVERY = 12;

const log = (data: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }));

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
    log({ expired: expired.length, overdue: overdue.length, reminders, jobs: jobs.length });
  }
}

export async function runWorkerLoop(shouldStop: () => boolean = () => false): Promise<void> {
  const api = clientBotApi();
  const adminApi = adminBotApi();
  if (!api) console.warn("TELEGRAM_CLIENT_BOT_TOKEN is not set: customer notifications stay queued.");
  if (!adminApi) console.warn("TELEGRAM_ADMIN_BOT_TOKEN is not set: staff notifications stay queued.");
  for (let tick = 0; !shouldStop(); tick++) {
    try {
      if (tick % SLOW_EVERY === 0) await slowTick();
      if (api) {
        const r = await sendClientNotifications(api);
        if (r.sent || r.failed || r.retried) log({ notifications: r });
      }
      if (adminApi) {
        const r = await sendAdminNotifications(adminApi);
        if (r.sent || r.failed || r.retried) log({ staffNotifications: r });
      }
    } catch (error) {
      console.error("worker tick failed", error instanceof Error ? error.message : error);
    }
    await new Promise((r) => setTimeout(r, FAST_MS));
  }
}

const globalForWorker = globalThis as unknown as { __workerStarted?: boolean };

/** Starts the loop once per process (guards against dev hot reloads). */
export function startInProcessWorker(): void {
  if (globalForWorker.__workerStarted) return;
  globalForWorker.__workerStarted = true;
  void runWorkerLoop();
}
