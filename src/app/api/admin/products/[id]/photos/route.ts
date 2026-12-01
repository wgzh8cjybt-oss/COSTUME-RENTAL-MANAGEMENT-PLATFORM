import { randomUUID } from "node:crypto";
import { z } from "zod";
import { authenticateStaffRequest } from "@/server/auth/staff-session";
import { authorize, Permission } from "@/server/auth/permissions";
import { DomainError } from "@/server/errors";
import { json, readJson, route } from "@/server/http";
import { getStorage } from "@/server/integrations/storage";
import {
  registerProductPhoto, reorderPhotos, requestPhotoProcessing, reviewProcessedPhoto, setCoverPhoto, setPhotoVisibility, STANDARD_PROCESSING,
} from "@/server/services/media";
import { parseInput } from "@/server/validation";

export const dynamic = "force-dynamic";

const MIME = ["image/jpeg", "image/png", "image/webp", "image/heic"] as const;
const MAX_BYTES = 15 * 1024 * 1024;

const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("order"), photoIds: z.array(z.uuid()).min(1) }),
  z.object({ action: z.literal("cover"), photoId: z.uuid() }),
  z.object({ action: z.literal("process"), photoId: z.uuid() }),
  // The name used by panels opened before the enhancement was added: the same processing.
  z.object({ action: z.literal("removeBackground"), photoId: z.uuid() }),
  z.object({ action: z.literal("review"), photoId: z.uuid(), decision: z.enum(["APPROVED", "REJECTED"]) }),
  /** Shown to customers or kept in the panel only (D-080). */
  z.object({ action: z.literal("visible"), photoId: z.uuid(), visible: z.boolean() }),
]);

/**
 * multipart/form-data with `file` → upload original to S3/R2 and attach (owner only);
 * JSON {action: "order" | "cover"} → manual order / cover (addendum A);
 * JSON {action: "process"} → queue processing (background removal + light/sharpness); {action: "review"} →
 * which version customers see: APPROVED (processed) or REJECTED (the original) (D-002).
 */
export const POST = route(async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { actor } = await authenticateStaffRequest(request);
  const productId = (await ctx.params).id;
  if ((request.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
    await authorize(actor, Permission.CATALOG_MANAGE, "photo.upload");
    const storage = getStorage();
    if (!storage) throw new DomainError("NOT_CONFIGURED", "Photo storage is not configured yet");
    const file = (await request.formData()).get("file");
    if (!(file instanceof File)) throw new DomainError("VALIDATION", "file is required");
    const mimeType = file.type as (typeof MIME)[number];
    if (!MIME.includes(mimeType)) throw new DomainError("VALIDATION", "Unsupported image type");
    if (file.size > MAX_BYTES) throw new DomainError("VALIDATION", "Image is larger than 15 MB");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const ext = mimeType === "image/jpeg" ? "jpg" : mimeType.split("/")[1];
    const key = `products/${productId}/${randomUUID()}.${ext}`;
    await storage.put(key, bytes, mimeType);
    const photo = await registerProductPhoto(actor, { productId, asset: { storageKey: key, mimeType, sizeBytes: bytes.byteLength } });
    return json({ photo }, { status: 201 });
  }
  const input = parseInput(action, await readJson(request));
  if (input.action === "order") await reorderPhotos(actor, { productId, photoIds: input.photoIds });
  else if (input.action === "cover") await setCoverPhoto(actor, { photoId: input.photoId });
  else if (input.action === "process" || input.action === "removeBackground") {
    await requestPhotoProcessing(actor, { photoId: input.photoId, operations: [...STANDARD_PROCESSING] });
  }
  else if (input.action === "visible") await setPhotoVisibility(actor, { photoId: input.photoId, visible: input.visible });
  else await reviewProcessedPhoto(actor, { photoId: input.photoId, decision: input.decision });
  return json({ ok: true });
});
