import "dotenv/config";
import { runWorkerLoop } from "@/server/jobs/worker-loop";

/**
 * Background worker (`npm run worker`). In production scripts/railway-start.mjs starts it next to
 * the web app and restarts it if it crashes (D-055).
 */
let stopping = false;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));
void runWorkerLoop(() => stopping);
