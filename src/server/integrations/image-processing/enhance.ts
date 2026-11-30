import sharp from "sharp";
import type { DecodedPhoto } from "./photo-io";

/**
 * «Світло і різкість» (D-002, owner 30.11.2026): brightness and sharpness only. No AI and no colour
 * changes: white balance, saturation and hue stay as on the original photo.
 * - Light, only for photos that are too dark: an underexposed photo (its brightest 0.5 % below 235) is
 *   brightened so that they reach ~245, at most ×1.4; a photo that is dark overall (median below 80) gets
 *   a gentle midtone lift (gamma ≥ 0.85). Blacks stay black and nothing is darkened: «auto levels» that
 *   pull the darkest tone down to black would turn a navy costume on a white background almost black.
 *   The curve changes brightness only: every pixel keeps its R:G:B proportions, so hues do not shift.
 *   A well-lit photo keeps its light as it is.
 * - Sharpness: a mild unsharp mask on lightness only (libvips sharpens L*), radius scaled to the size.
 * Deterministic: the same photo always gives the same result.
 */
const BRIGHT_ENOUGH = 235;
const TARGET_HIGHLIGHT = 245;
const MAX_GAIN = 1.4;
const DARK_MEDIAN = 80;
const TARGET_MEDIAN = 100;
const MIN_GAMMA = 0.85;

export type ToneStats = { lo: number; hi: number; median: number };
export type EnhanceReport = ToneStats & { gain: number; gamma: number; sigma: number };

/** Brightness (luma, 0…255) of an sRGB pixel. */
const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** 0.5 % / 50 % / 99.5 % brightness of interleaved RGB. */
export function toneStats(rgb: Uint8Array): ToneStats {
  const hist = new Uint32Array(256);
  const n = Math.floor(rgb.length / 3);
  for (let i = 0; i < n; i++) hist[Math.round(luma(rgb[i * 3]!, rgb[i * 3 + 1]!, rgb[i * 3 + 2]!))]!++;
  const at = (q: number) => {
    const target = q * n;
    let sum = 0;
    for (let v = 0; v < 256; v++) {
      sum += hist[v]!;
      if (sum >= target) return v;
    }
    return 255;
  };
  return { lo: at(0.005), hi: at(0.995), median: at(0.5) };
}

/** The brightness curve (256 entries) for these statistics, with the gain and gamma it uses. */
export function toneCurve(stats: ToneStats): { lut: Float64Array; gain: number; gamma: number } {
  const gain = stats.hi < BRIGHT_ENOUGH ? Math.min(MAX_GAIN, TARGET_HIGHLIGHT / Math.max(1, stats.hi)) : 1;
  const medianAfter = Math.min(255, Math.max(1, stats.median * gain));
  let gamma = medianAfter < DARK_MEDIAN ? Math.max(MIN_GAMMA, Math.log(TARGET_MEDIAN / 255) / Math.log(medianAfter / 255)) : 1;
  if (gamma > 0.98) gamma = 1;
  const lut = new Float64Array(256);
  for (let y = 0; y < 256; y++) {
    const v = Math.min(255, y * gain);
    lut[y] = gamma === 1 ? v : 255 * Math.pow(v / 255, gamma);
  }
  return { lut, gain, gamma };
}

/** Applies a brightness curve keeping each pixel's colour (R:G:B proportions). */
export function applyToneCurve(rgb: Uint8Array, lut: Float64Array): Buffer {
  const out = Buffer.alloc(rgb.length);
  for (let i = 0; i + 2 < rgb.length; i += 3) {
    const r = rgb[i]!;
    const g = rgb[i + 1]!;
    const b = rgb[i + 2]!;
    const y = luma(r, g, b);
    const y0 = Math.floor(y);
    const target = y0 >= 255 ? lut[255]! : lut[y0]! + (lut[y0 + 1]! - lut[y0]!) * (y - y0);
    let k = y > 0.5 ? target / y : 1;
    const peak = Math.max(r, g, b);
    if (peak * k > 255) k = 255 / peak; // too bright for this colour: stop at the brightest same-hue value
    out[i] = Math.round(r * k);
    out[i + 1] = Math.round(g * k);
    out[i + 2] = Math.round(b * k);
  }
  return out;
}

export async function enhancePhoto(photo: DecodedPhoto): Promise<DecodedPhoto & { report: EnhanceReport }> {
  const { width, height } = photo;
  // Statistics on a small copy: fast and insensitive to single noisy pixels.
  const small = await sharp(photo.rgb, { raw: { width, height, channels: 3 } })
    .resize(512, 512, { fit: "inside", withoutEnlargement: true })
    .raw()
    .toBuffer();
  const stats = toneStats(small);
  const { lut, gain, gamma } = toneCurve(stats);
  const toned = gain === 1 && gamma === 1 ? photo.rgb : applyToneCurve(photo.rgb, lut);
  const long = Math.max(width, height);
  const sigma = long <= 1500 ? 0.8 : long <= 3000 ? 1.2 : 1.6;
  const rgb = await sharp(toned, { raw: { width, height, channels: 3 } })
    .sharpen({ sigma, m1: 0.4, m2: 1.6, x1: 2, y2: 8, y3: 12 })
    .raw()
    .toBuffer();
  return { rgb, width, height, report: { ...stats, gain, gamma, sigma } };
}
