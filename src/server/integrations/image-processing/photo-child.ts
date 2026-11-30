import { writeFileSync } from "node:fs";
import { loadBiRefNet, predictAlpha } from "./birefnet";
import { enhancePhoto } from "./enhance";
import { decodePhoto, encodePhoto } from "./photo-io";
import { birefnetModelPath, birefnetThreads } from "./status";
import { ImageProcessingError, type ImageOperation, type PhotoChildReply } from "./types";

/**
 * One photo per process (started by ./local.ts): decode → mask from the ORIGINAL photo (background
 * removal) → light and sharpness (enhancement) → WebP, answer, exit. If the container runs out of memory,
 * the kernel stops this process first — not the web app or the worker (the worker then retries).
 */
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // not Linux: nothing to adjust
}

async function run(bytes: Uint8Array, operations: ImageOperation[]): Promise<PhotoChildReply> {
  try {
    const original = await decodePhoto(new Uint8Array(bytes));
    let alpha: Buffer | null = null;
    if (operations.includes("REMOVE_BACKGROUND")) {
      const session = await loadBiRefNet(birefnetModelPath(), birefnetThreads());
      try {
        alpha = await predictAlpha(session, original);
      } finally {
        await session.release();
      }
    }
    const photo = operations.includes("ENHANCE") ? await enhancePhoto(original) : original;
    return { ok: true, ...(await encodePhoto(photo, alpha)) };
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

process.once("message", (message: { bytes: Uint8Array; operations: ImageOperation[] }) => {
  void run(message.bytes, message.operations).then((reply) => process.send?.(reply, () => process.exit(0)));
});
