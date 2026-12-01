import { getStorage } from "@/server/integrations/storage";

export const dynamic = "force-dynamic";

/**
 * Catalog photos from the private storage bucket (D-059). Only product photos are public (the same
 * photos the catalog shows); keys are random per upload, so responses are cached for a year.
 */
const SAFE_KEY = /^products\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|jpeg|png|webp|heic)$/i;

/**
 * `tg/<key>.jpg` — the same photo as a JPEG for Telegram photo cards (D-073): processed photos are WebP with a
 * transparent background, which Telegram cannot always show; here they sit on the light catalog background.
 */
const TELEGRAM_BACKGROUND = "#f4f1fb";

export async function GET(_request: Request, ctx: { params: Promise<{ key: string[] }> }) {
  let key = (await ctx.params).key.map((part) => decodeURIComponent(part)).join("/");
  const forTelegram = key.startsWith("tg/") && key.endsWith(".jpg");
  if (forTelegram) key = key.slice(3, -4);
  if (!SAFE_KEY.test(key)) return new Response("Not found", { status: 404 });
  const storage = getStorage();
  if (!storage?.get) return new Response("Not found", { status: 404 });
  try {
    const object = await storage.get(key);
    if (!object) return new Response("Not found", { status: 404 });
    if (forTelegram) {
      const { default: sharp } = await import("sharp");
      const jpeg = await sharp(new Uint8Array(await new Response(object.body as BodyInit).arrayBuffer()))
        .rotate()
        .flatten({ background: TELEGRAM_BACKGROUND })
        .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 85 })
        .toBuffer();
      return new Response(new Uint8Array(jpeg), {
        headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable", "content-length": String(jpeg.byteLength) },
      });
    }
    return new Response(object.body as BodyInit, {
      headers: {
        "content-type": object.contentType,
        "cache-control": "public, max-age=31536000, immutable",
        ...(object.size ? { "content-length": String(object.size) } : {}),
      },
    });
  } catch (error) {
    console.error("media read failed", error instanceof Error ? error.message : error);
    return new Response("Storage unavailable", { status: 502 });
  }
}
