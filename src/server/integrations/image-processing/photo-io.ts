import sharp from "sharp";
import { ImageProcessingError } from "./types";

/** Decoding and encoding of catalog photos for the processing child process (D-002). */
export type DecodedPhoto = { rgb: Buffer; width: number; height: number };

/**
 * Decodes the photo the way customers see it (EXIF orientation applied); transparent pixels become white.
 * Done before the model is loaded, so a broken or unsupported file (e.g. HEIC) fails at once.
 */
export async function decodePhoto(bytes: Uint8Array): Promise<DecodedPhoto> {
  try {
    const { data, info } = await sharp(bytes, { failOn: "error", autoOrient: true })
      .flatten({ background: "#ffffff" })
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) throw new Error(`Expected 3 colour channels, got ${info.channels}`);
    return { rgb: data, width: info.width, height: info.height };
  } catch (error) {
    // Unsupported or broken file (e.g. HEIC): retrying will not help.
    throw new ImageProcessingError(`Cannot read the image: ${error instanceof Error ? error.message : String(error)}`, false);
  }
}

export type EncodedPhoto = { bytes: Uint8Array; mimeType: "image/webp"; width: number; height: number };

/** WebP for the catalog; with `alpha` (one byte per pixel) the background becomes transparent. */
export async function encodePhoto(photo: DecodedPhoto, alpha: Buffer | null): Promise<EncodedPhoto> {
  const { rgb, width, height } = photo;
  let image = sharp(rgb, { raw: { width, height, channels: 3 } });
  if (alpha) {
    if (alpha.length !== width * height) throw new Error("Unexpected mask size");
    image = image.joinChannel(alpha, { raw: { width, height, channels: 1 } });
  }
  const webp = await image.webp({ quality: 92, alphaQuality: 100, effort: 4 }).toBuffer();
  return { bytes: new Uint8Array(webp), mimeType: "image/webp", width, height };
}
