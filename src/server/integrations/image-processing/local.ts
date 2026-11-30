import { fork } from "node:child_process";
import path from "node:path";
import { BIREFNET_PROVIDER, imageProcessingOverride, localBackgroundRemovalStatus } from "./status";
import {
  ImageProcessingError, type ImageOperation, type ImageProcessingRequest, type ImageProcessingResult, type ImageProcessingService,
  type PhotoChildReply,
} from "./types";

/**
 * Photo processing on our own server (D-002), used by the worker only: background removal
 * (BiRefNet-general-lite) and «світло і різкість» run in a separate Node process per photo
 * (./photo-child.ts). The model needs ~6.6 GB of memory for one photo, so:
 * - the work never runs inside the web app or the worker loop (they keep working and answering);
 * - the child asks the kernel to be stopped first if the container runs out of memory;
 * - the memory is returned to the system as soon as the photo is done (the process exits).
 */
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

const CHILD = path.join(process.cwd(), "src", "server", "integrations", "image-processing", "photo-child.ts");
/** What this processor can do: everything else is refused (nothing is faked). */
const SUPPORTED: ReadonlySet<ImageOperation> = new Set(["REMOVE_BACKGROUND", "ENHANCE"]);

function runChild(
  bytes: Uint8Array, operations: ImageOperation[], timeoutMs: number, signal?: AbortSignal,
): Promise<Extract<PhotoChildReply, { ok: true }>> {
  return new Promise((resolve, reject) => {
    const child = fork(CHILD, [], { execArgv: ["--import", "tsx"], serialization: "advanced", stdio: ["ignore", "inherit", "inherit", "ipc"] });
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => finish(() => reject(new ImageProcessingError("Processing took too long", true))), timeoutMs);
    const onAbort = () => finish(() => reject(new ImageProcessingError("Processing was stopped", true)));
    signal?.addEventListener("abort", onAbort);
    child.once("message", (reply: PhotoChildReply) =>
      finish(() => (reply.ok ? resolve({ ...reply, bytes: new Uint8Array(reply.bytes) }) : reject(new ImageProcessingError(reply.message, reply.retryable)))),
    );
    child.once("error", (error) => finish(() => reject(new ImageProcessingError(`Cannot start processing: ${error.message}`, true))));
    // "close" comes after the last message, so a normal answer always wins over this.
    child.once("close", (code, sig) =>
      finish(() =>
        reject(
          new ImageProcessingError(
            sig === "SIGKILL" ? "Not enough memory on the server: the processing was stopped by the system" : `Processing stopped (${sig ?? `exit ${code}`})`,
            true,
          ),
        ),
      ),
    );
    child.send({ bytes, operations });
  });
}

export class LocalPhotoProcessor implements ImageProcessingService {
  readonly providerName = BIREFNET_PROVIDER;

  constructor(private readonly timeoutMs = DEFAULT_TIMEOUT_MS) {}

  async process(request: ImageProcessingRequest, signal?: AbortSignal): Promise<ImageProcessingResult> {
    const unsupported = request.operations.filter((op) => !SUPPORTED.has(op));
    if (unsupported.length) throw new ImageProcessingError(`Not available yet: ${unsupported.join(", ")}`, false);
    const out = await runChild(request.image.bytes, [...new Set(request.operations)], this.timeoutMs, signal);
    return { bytes: out.bytes, mimeType: out.mimeType, width: out.width, height: out.height, provider: this.providerName };
  }
}

/** The photo processor, or null when it cannot run here («очікує налаштування»). */
export function getImageProcessingService(): ImageProcessingService | null {
  const override = imageProcessingOverride();
  if (override !== undefined) return override;
  return localBackgroundRemovalStatus().available ? new LocalPhotoProcessor() : null;
}
