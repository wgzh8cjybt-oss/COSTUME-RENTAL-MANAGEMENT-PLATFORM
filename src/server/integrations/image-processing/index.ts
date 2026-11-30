/**
 * Photo processing (D-002) for the web app and services: the contract and whether it can run here.
 * The processor itself (a separate process with the model) is used by the worker only:
 * `getImageProcessingService()` in ./local.ts — so the web bundle never contains it.
 */
export { ImageProcessingError, type ImageOperation, type ImageProcessingRequest, type ImageProcessingResult, type ImageProcessingService } from "./types";
export { imageProcessingStatus, setImageProcessingOverride, type ImageProcessingStatus } from "./status";
