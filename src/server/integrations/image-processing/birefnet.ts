import type { InferenceSession } from "onnxruntime-node";
import sharp from "sharp";
import { encodePhoto, type DecodedPhoto, type EncodedPhoto } from "./photo-io";
import { ImageProcessingError } from "./types";

/**
 * Background removal with BiRefNet-general-lite (D-002): the model from rembg (MIT), run on the CPU by
 * onnxruntime-node, no external service. Pre- and post-processing repeat rembg's BiRefNet session
 * exactly (the version the owner compared on real photos):
 *   RGB → resize to 1024×1024 (Lanczos) → divide by the image maximum → normalize with the ImageNet
 *   mean/std → CHW float32; output: sigmoid(out[0][:, 0]) → min-max → ×255 (uint8) → resize back
 *   to the photo size (Lanczos) → alpha channel.
 * Only the alpha channel comes from here: colours are never changed by the model.
 * Runs only inside the child process (./photo-child.ts); the model file is downloaded at build time and
 * checked by SHA-256 (scripts/fetch-model.mjs).
 */
const SIZE = 1024;
const MEAN = [0.485, 0.456, 0.406] as const;
const STD = [0.229, 0.224, 0.225] as const;

export async function loadBiRefNet(modelPath: string, threads: number): Promise<InferenceSession> {
  const ort = await import("onnxruntime-node");
  // Arena and memory pattern off: the ~6 GB of intermediate tensors are returned right after the run.
  return ort.InferenceSession.create(modelPath, {
    executionProviders: ["cpu"],
    graphOptimizationLevel: "all",
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
    executionMode: "sequential",
    enableCpuMemArena: false,
    enableMemPattern: false,
  });
}

/** rembg `normalize`: interleaved RGB 1024×1024 → normalized CHW float32. */
export function toModelInput(rgb: Uint8Array): Float32Array {
  const n = SIZE * SIZE;
  if (rgb.length !== n * 3) throw new Error(`Expected ${n * 3} RGB bytes, got ${rgb.length}`);
  let max = 0;
  for (let i = 0; i < rgb.length; i++) if (rgb[i]! > max) max = rgb[i]!;
  const scale = 1 / Math.max(max, 1e-6);
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 3; c++) out[c * n + i] = (rgb[i * 3 + c]! * scale - MEAN[c]!) / STD[c]!;
  }
  return out;
}

/** rembg BiRefNet `predict`: logits of the first output channel → 8-bit mask (sigmoid, min-max, ×255). */
export function toMask(logits: Float32Array, pixels = SIZE * SIZE): Uint8Array {
  if (logits.length < pixels) throw new Error(`Expected at least ${pixels} values, got ${logits.length}`);
  // float32 like numpy in rembg; min/max are taken from the stored values, so (v - lo) is never negative
  // (a negative value would wrap around to 255 in a Uint8Array: an opaque dot in the background).
  const pred = new Float32Array(pixels);
  for (let i = 0; i < pixels; i++) pred[i] = 1 / (1 + Math.exp(-logits[i]!));
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < pixels; i++) {
    const v = pred[i]!;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const range = hi - lo;
  const mask = new Uint8Array(pixels);
  // A flat prediction (nothing found) has no range: rembg would divide by zero; we return "all background".
  if (!(range > 0)) return mask;
  for (let i = 0; i < pixels; i++) mask[i] = Math.min(255, Math.max(0, Math.floor(((pred[i]! - lo) / range) * 255)));
  return mask;
}

/** The BiRefNet mask at the photo's size: one byte of opacity per pixel (255 = the costume). */
export async function predictAlpha(session: InferenceSession, photo: DecodedPhoto): Promise<Buffer> {
  const { rgb, width, height } = photo;
  const resized = await sharp(rgb, { raw: { width, height, channels: 3 } })
    .resize(SIZE, SIZE, { fit: "fill", kernel: "lanczos3" })
    .raw()
    .toBuffer();
  const ort = await import("onnxruntime-node");
  const input = new ort.Tensor("float32", toModelInput(resized), [1, 3, SIZE, SIZE]);
  const outputs = await session.run({ [session.inputNames[0]!]: input });
  const first = outputs[session.outputNames[0]!];
  if (!first || !(first.data instanceof Float32Array)) throw new ImageProcessingError("Unexpected model output", false);
  const mask = toMask(first.data);
  // A one-channel image would come out as RGB unless the colour space is kept grey («b-w»).
  const alpha = await sharp(mask, { raw: { width: SIZE, height: SIZE, channels: 1 } })
    .resize(width, height, { fit: "fill", kernel: "lanczos3" })
    .toColourspace("b-w")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (alpha.info.channels !== 1 || alpha.data.length !== width * height) throw new Error("Unexpected mask size");
  return alpha.data;
}

/** The photo with a transparent background (WebP with alpha; colours untouched). */
export async function removeBackground(session: InferenceSession, photo: DecodedPhoto): Promise<EncodedPhoto> {
  return encodePhoto(photo, await predictAlpha(session, photo));
}
