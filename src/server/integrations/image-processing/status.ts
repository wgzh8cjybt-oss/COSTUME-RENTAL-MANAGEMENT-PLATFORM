import { existsSync, readFileSync } from "node:fs";
import { totalmem } from "node:os";
import path from "node:path";
import type { ImageProcessingService } from "./types";

/**
 * Whether background removal (D-002) can run on this server — without loading anything heavy, so the
 * web app can ask too. The work itself is done only by the worker (./local.ts, a separate process).
 * BiRefNet-general-lite needs ~6.6 GB of memory for one photo (measured; the same in Python), so with
 * less than MIN_MEMORY_BYTES the feature says "low-memory" instead of failing on every photo.
 */
export const BIREFNET_MODEL_FILE = "birefnet-general-lite.onnx";
export const BIREFNET_PROVIDER = "BiRefNet-general-lite (rembg, MIT) + світло/різкість (sharp) · onnxruntime-node";
export const MIN_MEMORY_BYTES = 7 * 1024 ** 3;

export function birefnetModelPath(): string {
  return process.env.BG_REMOVAL_MODEL_PATH?.trim() || path.join(process.cwd(), "models", BIREFNET_MODEL_FILE);
}

/** CPU threads for one photo: a few, so the web app keeps its share of the CPU. */
export function birefnetThreads(): number {
  const n = Number(process.env.BG_REMOVAL_THREADS);
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : 4;
}

/** Memory this container may use: the cgroup limit (Docker, Railway) or the machine's RAM. */
export function memoryLimitBytes(): number {
  const total = totalmem();
  for (const file of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
    try {
      const raw = readFileSync(file, "utf8").trim();
      if (raw === "max") return total;
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return Math.min(n, total);
    } catch {
      // no such cgroup file here
    }
  }
  return total;
}

export type LocalStatus = { available: true } | { available: false; reason: "disabled" | "no-model" | "low-memory"; memoryBytes?: number };

/** BG_REMOVAL_ENABLED=0 turns the feature off without a new deploy (e.g. if the server lacks memory). */
const disabled = () => /^(0|false|off|no)$/i.test(process.env.BG_REMOVAL_ENABLED?.trim() ?? "");

export function localBackgroundRemovalStatus(): LocalStatus {
  if (disabled()) return { available: false, reason: "disabled" };
  if (!existsSync(birefnetModelPath())) return { available: false, reason: "no-model" };
  const memoryBytes = memoryLimitBytes();
  if (memoryBytes < MIN_MEMORY_BYTES) return { available: false, reason: "low-memory", memoryBytes };
  return { available: true };
}

let override: ImageProcessingService | null | undefined;

/** Tests only: replace the processor (undefined restores the real one, null = "not configured"). */
export function setImageProcessingOverride(service: ImageProcessingService | null | undefined): void {
  override = service;
}

export function imageProcessingOverride(): ImageProcessingService | null | undefined {
  return override;
}

export type ImageProcessingStatus = {
  available: boolean;
  provider: string | null;
  /** Why it is not available: turned off, no model file on the server, or too little memory (GB shown). */
  reason: "disabled" | "no-model" | "low-memory" | null;
  memoryGb: number | null;
};

export function imageProcessingStatus(): ImageProcessingStatus {
  if (override !== undefined) {
    return override
      ? { available: true, provider: override.providerName, reason: null, memoryGb: null }
      : { available: false, provider: null, reason: "no-model", memoryGb: null };
  }
  const local = localBackgroundRemovalStatus();
  if (local.available) return { available: true, provider: BIREFNET_PROVIDER, reason: null, memoryGb: null };
  const memoryGb = local.memoryBytes ? Math.round((local.memoryBytes / 1024 ** 3) * 10) / 10 : null;
  return { available: false, provider: null, reason: local.reason, memoryGb };
}
