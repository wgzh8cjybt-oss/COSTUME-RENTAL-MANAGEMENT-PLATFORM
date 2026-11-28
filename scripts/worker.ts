import "dotenv/config";
import { hostname } from "node:os";
import { expireUnpaidHolds, markOverdueBookings } from "@/server/services/booking";
import { claimJobs, completeJob, failJob, jobHandlers } from "@/server/jobs/queue";

/**
 * Background worker (same codebase as the app). Every minute: expire unpaid holds,
 * mark overdue rentals, run queued jobs. Notification sending is added at stage 6A.
 */
const WORKER_ID = `${hostname()}:${process.pid}`;
const INTERVAL_MS = 60_000;
let stopping = false;

async function tick() {
  const expired = await expireUnpaidHolds();
  const overdue = await markOverdueBookings();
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
  if (expired.length || overdue.length || jobs.length) {
    console.log(JSON.stringify({ at: new Date().toISOString(), expired: expired.length, overdue: overdue.length, jobs: jobs.length }));
  }
}

async function main() {
  process.on("SIGTERM", () => (stopping = true));
  process.on("SIGINT", () => (stopping = true));
  while (!stopping) {
    try {
      await tick();
    } catch (error) {
      console.error("worker tick failed", error);
    }
    await new Promise((r) => setTimeout(r, INTERVAL_MS));
  }
}

void main();
