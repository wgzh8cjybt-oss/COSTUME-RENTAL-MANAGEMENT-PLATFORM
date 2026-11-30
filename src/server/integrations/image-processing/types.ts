/**
 * AI photo processing contract (addendum A). Provider (D-002, decided 30.11.2026): background removal
 * with BiRefNet-general-lite on our own server (./local.ts). Without the model file or with too little
 * memory `getImageProcessingService()` (./index.ts) returns null and the panel says so honestly.
 */
export type ImageOperation = "REMOVE_BACKGROUND" | "REPLACE_BACKGROUND" | "ENHANCE" | "UPSCALE";

export type ImageProcessingRequest = {
  image: { bytes: Uint8Array; mimeType: string };
  operations: ImageOperation[];
  /** For REPLACE_BACKGROUND: solid colour (#RRGGBB) or a preset name defined later. */
  background?: { color?: string; preset?: string };
};

export type ImageProcessingResult = {
  bytes: Uint8Array;
  mimeType: string;
  width?: number;
  height?: number;
  /** Provider name and model/version, stored for traceability. */
  provider: string;
};

export interface ImageProcessingService {
  readonly providerName: string;
  process(request: ImageProcessingRequest, signal?: AbortSignal): Promise<ImageProcessingResult>;
}

/** Errors that are worth retrying (timeouts, rate limits, 5xx) vs permanent ones. */
export class ImageProcessingError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "ImageProcessingError";
  }
}

/** What the photo-processing child process answers (./photo-child.ts → ./local.ts). */
export type PhotoChildReply =
  | { ok: true; bytes: Uint8Array; mimeType: string; width: number; height: number }
  | { ok: false; message: string; retryable: boolean };
