import { hostname } from "node:os";
import { enqueueReturnReminders, expireUnpaidHolds, markOverdueBookings } from "@/server/services/booking";
import { reconcileCardPayments } from "@/server/services/payments";
import { adminBotApi, clientBotApi } from "@/server/integrations/telegram/bot-api";
import { sendAdminNotifications, sendClientNotifications } from "./notification-sender";
import { processDuePhotos } from "./photo-processor";
import { trackActiveWaybills } from "@/server/services/nova-poshta";
import { fillExampleTerms, rewordExampleTerms } from "@/server/services/texts";
import {
  applyOwnerPriceSheets, applyOwnerSetup20261201, prepareCatalogForTesting20261201, approveStarterPhotos, autoImportStarterCatalog, hideStarterExtraPhotos, publishStarterAtZero,
} from "@/server/services/starter-catalog";
import { claimJobs, completeJob, failJob, jobHandlers } from "./queue";
import "./handlers"; // registers job handlers (stage 6C: delete group greetings)

/**
 * Background work (one loop per process):
 * - every 5 s: send queued notifications through the client and admin bots;
 * - every 60 s: expire unpaid holds, mark overdue rentals, queue return reminders, run jobs, approve the
 *   owner's checked starter photos once processed (D-077), Nova Poshta tracking every 30 min (D-078);
 * - every 10 s: background removal for queued catalog photos (D-002). It runs alongside, not inside the
 *   tick: one photo takes ~10–20 s in a separate process, and notifications must not wait for it.
 * Without bot tokens notifications simply stay queued (nothing is faked).
 * Runs as its own process: `npm run worker` locally; in production scripts/railway-start.mjs starts it
 * next to the web app and restarts it if it crashes (D-055).
 * All steps are safe with several processes (row locks / SKIP LOCKED / dedupe keys).
 */
const WORKER_ID = `${hostname()}:${process.pid}`;
const FAST_MS = 5_000;
const SLOW_EVERY = 12;

const log = (data: Record<string, unknown>) => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }));

/** Owner: «Я одобряю фотографии» — asked until every starter photo is processed and handled (D-077). */
let starterPhotosOpen = true;

async function approveOwnerPhotos() {
  if (!starterPhotosOpen) return;
  try {
    const r = await approveStarterPhotos();
    if (r.approved.length) log({ starterPhotosApproved: r.approved.length });
    starterPhotosOpen = r.matched === 0 || r.waiting > 0;
  } catch (error) {
    console.error(JSON.stringify({ worker: "starter-photos", error: error instanceof Error ? error.message : String(error) }));
  }
}

async function slowTick() {
  await approveOwnerPhotos();
  // Nova Poshta parcels of open orders (D-078): asked every 30 minutes, only with the key.
  const parcels = await trackActiveWaybills().catch((error: unknown) => {
    console.error(JSON.stringify({ worker: "np-tracking", error: error instanceof Error ? error.message : String(error) }));
    return null;
  });
  if (parcels?.checked) log({ npTracking: parcels });
  const expired = await expireUnpaidHolds();
  const overdue = await markOverdueBookings();
  const reminders = await enqueueReturnReminders();
  const cardPayments = await reconcileCardPayments().catch((error: unknown) => {
    console.error(JSON.stringify({ worker: "card-payments", error: error instanceof Error ? error.message : String(error) }));
    return 0;
  });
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
  if (expired.length || overdue.length || reminders || jobs.length || cardPayments) {
    log({ expired: expired.length, overdue: overdue.length, reminders, jobs: jobs.length, cardPayments });
  }
}

let photoRun: Promise<void> | null = null;

function startPhotoProcessing() {
  if (photoRun) return;
  photoRun = processDuePhotos()
    .then((r) => {
      if (r.done || r.failed || r.recovered) log({ photos: r });
    })
    .catch((error: unknown) => console.error(JSON.stringify({ worker: "photos", error: error instanceof Error ? error.message : String(error) })))
    .finally(() => {
      photoRun = null;
    });
}

export async function runWorkerLoop(shouldStop: () => boolean = () => false): Promise<void> {
  const api = clientBotApi();
  const adminApi = adminBotApi();
  if (!api) console.warn("TELEGRAM_CLIENT_BOT_TOKEN is not set: customer notifications stay queued.");
  if (!adminApi) console.warn("TELEGRAM_ADMIN_BOT_TOKEN is not set: staff notifications stay queued.");
  // The owner's costumes from the chat photos, added once as drafts (D-071); in the background, never fatal.
  void autoImportStarterCatalog()
    .then((r) => r.ran && log({ starterCatalog: r }))
    // Then the prices the owner sent in the chat, into what is still empty (D-074).
    .then(() => applyOwnerPriceSheets())
    .then((r) => r.filled.length > 0 && log({ ownerPrices: r }))
    // Owner: «Показать с ценой 0 грн» — the costumes go to the client catalog at 0 UAH, once (D-075).
    .then(() => publishStarterAtZero())
    .then((r) => r.published.length > 0 && log({ starterPublished: r.published.length }))
    // One photo per costume for now, more photos later (D-080).
    .then(() => hideStarterExtraPhotos())
    .then((r) => r.hidden > 0 && log({ starterExtraPhotosHidden: r.hidden }))
    // Pickup hours, cleaning time, Nova Poshta days and one unit to try an order (owner 01.12, D-084).
    .then(() => applyOwnerSetup20261201())
    .then((r) => r.ran && log({ ownerSetup: r }))
    // The mouse's prices for costumes at 0 ₴, 1 ₴ to try buying, one unit each (owner 01.12, D-085/D-086).
    .then(() => prepareCatalogForTesting20261201())
    .then((r) => r.ran && log({ readyForTesting: r }))
    .catch((error: unknown) => console.error(JSON.stringify({ worker: "starter-catalog", error: error instanceof Error ? error.message : String(error) })));
  // Owner: «пропиши условия, хотя бы пример» — example terms where nothing is written yet, once (D-081).
  void fillExampleTerms()
    .then((r) => r.filled.length > 0 && log({ exampleTerms: r.filled }))
    // Owner: «Або застава, або завдаток… Я предлагаю завдаток» — the untouched examples say «завдаток», once (D-087).
    .then(() => rewordExampleTerms())
    .then((r) => (r.reworded.length > 0 || r.kept.length > 0) && log({ termsZavdatok: r }))
    .catch((error: unknown) => console.error(JSON.stringify({ worker: "example-terms", error: error instanceof Error ? error.message : String(error) })));
  for (let tick = 0; !shouldStop(); tick++) {
    try {
      if (tick % SLOW_EVERY === 0) await slowTick();
      if (tick % 2 === 0) startPhotoProcessing();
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
  await photoRun;
}
