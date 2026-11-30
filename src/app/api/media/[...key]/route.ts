import { getStorage } from "@/server/integrations/storage";

export const dynamic = "force-dynamic";

/**
 * Catalog photos from the private storage bucket (D-059). Only product photos are public (the same
 * photos the catalog shows); keys are random per upload, so responses are cached for a year.
 */
const SAFE_KEY = /^products\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|jpeg|png|webp|heic)$/i;

export async function GET(_request: Request, ctx: { params: Promise<{ key: string[] }> }) {
  const key = (await ctx.params).key.map((part) => decodeURIComponent(part)).join("/");
  if (!SAFE_KEY.test(key)) return new Response("Not found", { status: 404 });
  const storage = getStorage();
  if (!storage?.get) return new Response("Not found", { status: 404 });
  try {
    const object = await storage.get(key);
    if (!object) return new Response("Not found", { status: 404 });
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
