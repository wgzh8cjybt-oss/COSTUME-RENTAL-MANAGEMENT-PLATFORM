/**
 * Runs once when the Next.js server starts (not during build):
 * - starts the background worker inside the app unless RUN_WORKER=false (D-055);
 * - sets bot webhooks / commands / Mini App button when APP_BASE_URL is https.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  if (process.env.NODE_ENV !== "production" && process.env.RUN_WORKER !== "true") return; // dev: opt-in
  if (process.env.RUN_WORKER !== "false") {
    const { startInProcessWorker } = await import("./server/jobs/worker-loop");
    startInProcessWorker();
  }
  const { setupBots } = await import("./server/integrations/telegram/setup");
  setupBots().catch((e) => console.error("Bot setup failed:", e instanceof Error ? e.message : e));
}
