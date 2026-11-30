import { writeFileSync } from "node:fs";
import { decodePhoto, loadBiRefNet, removeBackground } from "./birefnet";
import { birefnetModelPath, birefnetThreads } from "./status";
import { ImageProcessingError, type CutoutReply } from "./types";

/**
 * One photo per process (started by ./local.ts): load the model, remove the background, answer, exit.
 * If the container runs out of memory, the kernel stops this process first — not the web app or the
 * worker (the worker then records a retryable failure).
 */
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // not Linux: nothing to adjust
}

async function run(bytes: Uint8Array): Promise<CutoutReply> {
  try {
    const photo = await decodePhoto(new Uint8Array(bytes));
    const session = await loadBiRefNet(birefnetModelPath(), birefnetThreads());
    try {
      return { ok: true, ...(await removeBackground(session, photo)) };
    } finally {
      await session.release();
    }
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      retryable: error instanceof ImageProcessingError ? error.retryable : true,
    };
  }
}

// The worker went away (restart, deploy): stop at once; the photo is queued again later.
process.once("disconnect", () => process.exit(0));

process.once("message", (message: { bytes: Uint8Array }) => {
  void run(message.bytes).then((reply) => process.send?.(reply, () => process.exit(0)));
});
