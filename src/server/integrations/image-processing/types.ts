/**
 * AI photo processing contract (addendum A). No provider is chosen yet (DECISIONS D-002):
 * there is deliberately NO implementation — `getImageProcessingService()` returns null and
 * the UI must show "awaiting configuration". Implemented at stage 7.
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

export function getImageProcessingService(): ImageProcessingService | null {
  // TODO(stage 7): instantiate the provider chosen in DECISIONS D-002.
  return null;
}
