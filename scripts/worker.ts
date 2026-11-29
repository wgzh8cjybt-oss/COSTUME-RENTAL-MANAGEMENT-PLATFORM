import "dotenv/config";
import { runWorkerLoop } from "@/server/jobs/worker-loop";

/**
 * Standalone background worker (`npm run worker`) — for a separate process/service.
 * On Railway the same loop runs inside the web app by default (RUN_WORKER, D-055).
 */
let stopping = false;
process.on("SIGTERM", () => (stopping = true));
process.on("SIGINT", () => (stopping = true));
void runWorkerLoop(() => stopping);
