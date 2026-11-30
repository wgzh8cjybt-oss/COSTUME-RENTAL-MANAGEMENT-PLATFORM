import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setImageProcessingOverride } from "@/server/integrations/image-processing";
import { cancelBooking, transitionBooking } from "@/server/services/booking";
import { addManualBlock } from "@/server/services/inventory";
import { getUnitCalendar } from "@/server/services/calendar";
import { processInboundOnce } from "@/server/services/inbound-events";
import {
  claimPhotosForProcessing, completePhotoProcessing, failPhotoProcessing, getCustomerPhotos, MAX_PROCESSING_ATTEMPTS,
  registerProductPhoto, reorderPhotos, requestPhotoProcessing, reviewProcessedPhoto, setCoverPhoto,
} from "@/server/services/media";
import { authenticateStaff } from "@/server/services/staff";
import { createProduct } from "@/server/services/catalog";
import {
  NOW, book, configure, db, expectDomainError, hoursAfter, makeCostume, makeCustomer, makeOwner, makeStaff,
  pickupBooking, resetDb,
} from "./helpers";

describe("security and idempotency (SPEC §23)", () => {
  beforeEach(resetDb);

  it("#16 the same webhook delivered twice has exactly one effect; a failed one can be retried", async () => {
    const owner = await makeOwner();
    let calls = 0;
    const handler = async (tx: Parameters<Parameters<typeof processInboundOnce>[2]>[0]) => {
      calls++;
      await tx.auditLog.create({ data: { actorType: "SYSTEM", action: "webhook.effect" } });
      return "done";
    };
    const [a, b] = await Promise.all([
      processInboundOnce("telegram:client", "update-42", handler),
      processInboundOnce("telegram:client", "update-42", handler),
    ]);
    const c = await processInboundOnce("telegram:client", "update-42", handler);
    expect([a.duplicate, b.duplicate].sort()).toEqual([false, true]);
    expect(c.duplicate).toBe(true);
    expect(await db().auditLog.count({ where: { action: "webhook.effect" } })).toBe(1);
    // Failure → nothing recorded → the retry is processed.
    await expect(processInboundOnce("telegram:client", "update-43", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    const retry = await processInboundOnce("telegram:client", "update-43", handler);
    expect(retry.duplicate).toBe(false);
    void owner;
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("#17 unauthorized users cannot run admin actions; denials are audited", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const customer = await makeCustomer();
    const { bookingId } = await book(customer, pickupBooking(variant()));
    // A customer calling a staff operation.
    await expectDomainError(transitionBooking(customer, { bookingId, to: "PREPARING" }), "FORBIDDEN");
    // An unknown Telegram user (knows the bot command, not on the allowlist).
    await expectDomainError(authenticateStaff(999_999_999n, "admin_bot:/start"), "FORBIDDEN");
    // A deactivated staff member.
    const staff = await makeStaff();
    const row = await db().staffUser.findUniqueOrThrow({ where: { id: (staff as { staffId: string }).staffId } });
    await db().staffUser.update({ where: { id: row.id }, data: { isActive: false } });
    await expectDomainError(authenticateStaff(row.telegramId!, "admin_bot:/menu"), "FORBIDDEN");
    const denials = await db().auditLog.findMany({ where: { success: false } });
    expect(denials.map((d) => d.action).sort()).toEqual(["auth.staff_denied", "auth.staff_denied", "booking.status.PREPARING"]);
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("RESERVED");
    // An active owner is authenticated.
    const ownerRow = await db().staffUser.findFirstOrThrow({ where: { role: "OWNER" } });
    expect((await authenticateStaff(ownerRow.telegramId!, "admin_bot:/start")).type).toBe("STAFF");
    // Customers can only cancel their own bookings.
    await expectDomainError(cancelBooking(await makeCustomer(), { bookingId, reason: "not mine" }), "NOT_FOUND");
  });

  it("invalid input is a VALIDATION domain error, not a crash", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const err = await expectDomainError(
      book(await makeCustomer(), pickupBooking(variant(), { contactPhone: "12345" })),
      "VALIDATION",
    );
    expect(JSON.stringify(err.details)).toContain("contactPhone");
  });
});

describe("photos and AI processing lifecycle (addendum A, #24)", () => {
  beforeEach(resetDb);
  afterEach(() => setImageProcessingOverride(undefined));
  // Processing «is set up» from the moment a test asks for it (uploads before that are not auto-queued).
  const processingOn = () =>
    setImageProcessingOverride({ providerName: "test", process: async () => ({ bytes: new Uint8Array(), mimeType: "image/png", provider: "test" }) });

  const asset = (key: string) => ({ storageKey: key, mimeType: "image/jpeg" as const, sizeBytes: 1000 });

  it("order, cover, async processing with retries; customers see only approved processed versions", async () => {
    const owner = await makeOwner();
    const product = await createProduct(owner, {
      sku: "PH-1", slug: "photo-test", name: { uk: "Фото" }, dayPrice: 1, deposit: 1, variants: [{ sizeLabel: "ONE" }],
    });
    const p1 = await registerProductPhoto(owner, { productId: product.id, asset: asset("orig/1.jpg") });
    const p2 = await registerProductPhoto(owner, { productId: product.id, asset: asset("orig/2.jpg") });
    expect(p1.isCover).toBe(true);
    expect(p2.isCover).toBe(false);
    await reorderPhotos(owner, { productId: product.id, photoIds: [p2.id, p1.id] });
    await setCoverPhoto(owner, { photoId: p2.id });
    expect((await getCustomerPhotos(product.id)).map((p) => p.storageKey)).toEqual(["orig/2.jpg", "orig/1.jpg"]);

    processingOn();
    await requestPhotoProcessing(owner, { photoId: p1.id, operations: ["REMOVE_BACKGROUND", "ENHANCE"] }, { now: NOW });
    let claimed = await claimPhotosForProcessing(10, { now: NOW });
    expect(claimed.map((c) => c.id)).toEqual([p1.id]);
    expect(await claimPhotosForProcessing(10, { now: NOW })).toEqual([]); // locked / not pending
    await failPhotoProcessing({ photoId: p1.id, error: "provider timeout", retryable: true }, { now: NOW });
    let row = await db().productPhoto.findUniqueOrThrow({ where: { id: p1.id } });
    expect(row.processingStatus).toBe("PENDING");
    expect(row.nextAttemptAt!.getTime()).toBeGreaterThan(NOW.getTime());
    expect(await claimPhotosForProcessing(10, { now: NOW })).toEqual([]); // backoff
    claimed = await claimPhotosForProcessing(10, { now: hoursAfter(NOW, 1) });
    expect(claimed[0]!.processingAttempts).toBe(2);
    await completePhotoProcessing({ photoId: p1.id, asset: { ...asset("processed/1.png"), mimeType: "image/png" } });
    row = await db().productPhoto.findUniqueOrThrow({ where: { id: p1.id } });
    expect(row).toMatchObject({ processingStatus: "DONE", approvalStatus: "PENDING" });
    // Not approved yet → still the original.
    expect((await getCustomerPhotos(product.id)).find((p) => p.photoId === p1.id)!.storageKey).toBe("orig/1.jpg");
    await reviewProcessedPhoto(owner, { photoId: p1.id, decision: "APPROVED" });
    const shown = (await getCustomerPhotos(product.id)).find((p) => p.photoId === p1.id)!;
    expect(shown).toMatchObject({ storageKey: "processed/1.png", processed: true });
    // The original is kept.
    expect(await db().mediaAsset.count({ where: { storageKey: "orig/1.jpg", kind: "ORIGINAL" } })).toBe(1);
  });

  it("non-retryable errors and exhausted retries end in FAILED; rejected versions are never shown", async () => {
    const owner = await makeOwner();
    const product = await createProduct(owner, {
      sku: "PH-2", slug: "photo-test-2", name: { uk: "Фото" }, dayPrice: 1, deposit: 1, variants: [{ sizeLabel: "ONE" }],
    });
    const p = await registerProductPhoto(owner, { productId: product.id, asset: asset("orig/a.jpg") });
    processingOn();
    await requestPhotoProcessing(owner, { photoId: p.id, operations: ["UPSCALE"] }, { now: NOW });
    await claimPhotosForProcessing(1, { now: NOW });
    await failPhotoProcessing({ photoId: p.id, error: "unsupported image", retryable: false }, { now: NOW });
    expect((await db().productPhoto.findUniqueOrThrow({ where: { id: p.id } })).processingStatus).toBe("FAILED");

    await db().productPhoto.update({ where: { id: p.id }, data: { processingStatus: "PENDING", processingAttempts: MAX_PROCESSING_ATTEMPTS - 1, nextAttemptAt: NOW } });
    await claimPhotosForProcessing(1, { now: NOW });
    await failPhotoProcessing({ photoId: p.id, error: "timeout", retryable: true }, { now: NOW });
    expect((await db().productPhoto.findUniqueOrThrow({ where: { id: p.id } })).processingStatus).toBe("FAILED");

    await requestPhotoProcessing(owner, { photoId: p.id, operations: ["ENHANCE"] }, { now: NOW });
    await claimPhotosForProcessing(1, { now: NOW });
    await completePhotoProcessing({ photoId: p.id, asset: asset("processed/a.jpg") });
    await reviewProcessedPhoto(owner, { photoId: p.id, decision: "REJECTED" });
    expect((await getCustomerPhotos(product.id))[0]!.storageKey).toBe("orig/a.jpg");
  });
});

describe("calendar (SPEC §8)", () => {
  beforeEach(resetDb);

  it("shows real bookings, manual blocks and maintenance per unit", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units, product } = await makeCostume(owner, { units: 2 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await addManualBlock(owner, {
      unitId: units.ONE![1]!, startsAt: new Date("2026-12-05T00:00:00Z"), endsAt: new Date("2026-12-06T00:00:00Z"), reason: "photo shoot",
    });
    await expectDomainError(
      addManualBlock(owner, { unitId: units.ONE![0]!, startsAt: new Date("2026-12-10T00:00:00Z"), endsAt: null, reason: "conflict" }),
      "CONFLICT",
    );
    const cal = await getUnitCalendar(owner, {
      from: new Date("2026-12-01T00:00:00Z"), to: new Date("2027-01-01T00:00:00Z"), productId: product.id,
    }, { now: NOW });
    expect(cal).toHaveLength(2);
    const u1 = cal.find((c) => c.unit.id === units.ONE![0])!;
    expect(u1.segments).toHaveLength(1);
    expect(u1.segments[0]).toMatchObject({ category: "BOOKED", booking: { id: bookingId, startDate: "2026-12-10", endDate: "2026-12-12" } });
    const u2 = cal.find((c) => c.unit.id === units.ONE![1])!;
    expect(u2.segments[0]).toMatchObject({ category: "BLOCKED", reason: "photo shoot" });
    await expectDomainError(getUnitCalendar(await makeCustomer(), { from: NOW, to: hoursAfter(NOW, 24) }), "FORBIDDEN");
  });
});
