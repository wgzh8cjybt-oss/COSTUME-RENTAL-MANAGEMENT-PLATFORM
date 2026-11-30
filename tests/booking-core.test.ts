import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { isDomainError } from "@/server/errors";
import { checkAvailability, createBooking } from "@/server/services/booking";
import { markDamaged, recordTechCheck, startMaintenance } from "@/server/services/inventory";
import { updateSettings } from "@/server/services/settings";
import {
  NOW, book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, npBooking, pickupBooking, resetDb,
} from "./helpers";

describe("booking core (SPEC §23)", () => {
  beforeEach(resetDb);

  it("#1 two+ customers book the last unit at the same time → exactly one RESERVED", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { units: 1 });
    const customers = await Promise.all(Array.from({ length: 8 }, () => makeCustomer()));
    const results = await Promise.allSettled(customers.map((c) => book(c, pickupBooking(variant()))));
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(7);
    for (const f of failed) expect(isDomainError((f as PromiseRejectedResult).reason, "UNAVAILABLE")).toBe(true);
    expect(await db().booking.count()).toBe(1);
    expect(await db().unitAllocation.count({ where: { active: true } })).toBe(1);
    const b = await db().booking.findFirstOrThrow();
    expect(b.status).toBe("RESERVED");
    expect(b.paymentStatus).toBe("UNPAID"); // auto-confirmed ≠ paid
  });

  it("#2 overlapping an existing rental is rejected", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    await book(await makeCustomer(), pickupBooking(variant()));
    await expectDomainError(
      book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-11T10:00", returnAt: "2026-12-14T10:00" })),
      "UNAVAILABLE",
    );
  });

  it("#3 preparation/return buffers between rentals are enforced (global and per product)", async () => {
    const owner = await makeOwner();
    await configure(owner); // before 12 h, after 24 h
    const { variant } = await makeCostume(owner);
    await book(await makeCustomer(), pickupBooking(variant())); // 10.12 10:00 → 12.12 10:00, busy until 13.12 10:00
    // Next pickup 13.12 09:00 needs prep from 12.12 21:00 → inside the after-buffer.
    await expectDomainError(
      book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-13T09:00", returnAt: "2026-12-14T09:00" })),
      "UNAVAILABLE",
    );
    // 13.12 22:00 − 12 h = 13.12 10:00 → exactly at the end of the buffer: allowed ([) ranges).
    const ok = await book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-13T22:00", returnAt: "2026-12-14T22:00" }));
    expect(ok.number).toMatch(/^R-2026-\d{6}$/);
  });

  it("#3b Nova Poshta adds transit days before and after the rental", async () => {
    const owner = await makeOwner();
    await configure(owner); // transit 1 day each way
    const { variant } = await makeCostume(owner);
    await book(await makeCustomer(), npBooking(variant())); // 20–22.12, ships 19.12, back 23.12 (+24 h)
    const alloc = await db().unitAllocation.findFirstOrThrow({ where: { active: true } });
    expect(alloc.startsAt.toISOString()).toBe("2026-12-18T10:00:00.000Z"); // 19.12 00:00 Kyiv − 12 h
    expect(alloc.endsAt!.toISOString()).toBe("2026-12-24T22:00:00.000Z"); // 24.12 00:00 Kyiv + 24 h
    await expectDomainError(
      book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-24T12:00", returnAt: "2026-12-25T12:00" })),
      "UNAVAILABLE",
    );
  });

  it("#4 unit in cleaning: blocked until the ready date, or fully without a date", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner);
    const unitId = units.ONE![0]!;
    const { taskId } = await startMaintenance(owner, { unitId, type: "CLEANING" }, { now: NOW });
    await expectDomainError(book(await makeCustomer(), pickupBooking(variant())), "UNAVAILABLE");
    await expectDomainError(
      book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2027-03-01T10:00", returnAt: "2027-03-02T10:00" })),
      "UNAVAILABLE",
    );
    await db().maintenanceTask.update({ where: { id: taskId }, data: { expectedReadyAt: new Date("2026-12-15T10:00:00Z") } });
    await db().costumeUnit.update({ where: { id: unitId }, data: { readyAt: new Date("2026-12-15T10:00:00Z") } });
    await expectDomainError(book(await makeCustomer(), pickupBooking(variant())), "UNAVAILABLE"); // 10.12 < ready
    const ok = await book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-20T10:00", returnAt: "2026-12-21T10:00" }));
    expect(ok.replayed).toBe(false);
  });

  it("#5 damaged unit is not bookable", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner);
    await markDamaged(owner, { unitId: units.ONE![0]!, description: "torn seam" }, { now: NOW });
    await expectDomainError(book(await makeCustomer(), pickupBooking(variant())), "UNAVAILABLE");
  });

  it("#6 several different costumes in one booking are reserved atomically", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const a = await makeCostume(owner, { dayPrice: 80_000, deposit: 200_000 });
    const b = await makeCostume(owner, { dayPrice: 50_000, deposit: 100_000, units: 2 });
    const res = await book(await makeCustomer(), pickupBooking(a.variant(), {
      items: [{ variantId: a.variant(), quantity: 1 }, { variantId: b.variant(), quantity: 2 }],
    }));
    const booking = await db().booking.findUniqueOrThrow({ where: { id: res.bookingId }, include: { items: { include: { units: true } } } });
    expect(booking.items).toHaveLength(2);
    expect(booking.items.flatMap((i) => i.units)).toHaveLength(3);
    expect(booking.billableDays).toBe(2);
    expect(booking.rentAmount).toBe(2 * 80_000 + 2 * 2 * 50_000);
    expect(booking.depositAmount).toBe(200_000 + 2 * 100_000);
    expect(booking.totalDue).toBe(booking.rentAmount + booking.depositAmount);
    expect(await db().unitAllocation.count({ where: { active: true } })).toBe(3);
  });

  it("#7 one unavailable item → no booking, the item is named, alternatives offered", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const a = await makeCostume(owner);
    const b = await makeCostume(owner, { sizes: ["S", "M"] });
    await book(await makeCustomer(), pickupBooking(b.variant("S")));
    const err = await expectDomainError(
      book(await makeCustomer(), pickupBooking(a.variant(), {
        items: [{ variantId: a.variant(), quantity: 1 }, { variantId: b.variant("S"), quantity: 1 }],
      })),
      "UNAVAILABLE",
    );
    const details = err.details as { lines: Array<{ variantId: string }>; alternatives: { otherVariants: Array<{ variantId: string }>; otherDates: unknown[] } };
    expect(details.lines.map((l) => l.variantId)).toEqual([b.variant("S")]);
    expect(details.alternatives.otherVariants.map((v) => v.variantId)).toContain(b.variant("M"));
    expect(details.alternatives.otherDates.length).toBeGreaterThan(0);
    expect(await db().booking.count()).toBe(1); // nothing partial was saved
    expect(await db().unitAllocation.count({ where: { active: true } })).toBe(1);
  });

  it("#18 repeated submission with the same idempotency key returns the same booking", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { units: 3 });
    const customer = await makeCustomer();
    const input = pickupBooking(variant());
    const [r1, r2] = await Promise.all([book(customer, input), book(customer, input)]);
    const r3 = await book(customer, input);
    expect(r1.bookingId).toBe(r2.bookingId);
    expect(r3).toMatchObject({ bookingId: r1.bookingId, replayed: true });
    expect(await db().booking.count()).toBe(1);
  });

  it("#19 booking numbers stay unique under concurrency", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { units: 10 });
    const results = await Promise.all(
      Array.from({ length: 10 }, async () => book(await makeCustomer(), pickupBooking(variant()))),
    );
    const numbers = results.map((r) => r.number).sort();
    expect(new Set(numbers).size).toBe(10);
    expect(numbers[0]).toBe("R-2026-000001");
    expect(numbers[9]).toBe("R-2026-000010");
  });

  it("#27 inflatable with faulty or unchecked blower/battery is not bookable", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner, { inflatable: true, techStatus: "UNCHECKED" });
    await expectDomainError(book(await makeCustomer(), pickupBooking(variant())), "UNAVAILABLE");
    await recordTechCheck(owner, { unitId: units.ONE![0]!, status: "OK" }, { now: NOW });
    const ok = await book(await makeCustomer(), pickupBooking(variant()));
    // A failed tech check later relocates or flags the future booking.
    const res = await recordTechCheck(owner, { unitId: units.ONE![0]!, status: "FAULTY", faults: "blower" }, { now: NOW });
    expect(res.unresolved.map((u) => u.bookingId)).toEqual([ok.bookingId]);
    expect(await db().notification.count({ where: { templateKey: "admin.unit_conflict" } })).toBe(1);
    await expectDomainError(
      book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-20T10:00", returnAt: "2026-12-21T10:00" })),
      "UNAVAILABLE",
    );
  });

  it("refuses to book until the owner has configured the rules (no invented values)", async () => {
    const owner = await makeOwner();
    const { variant } = await makeCostume(owner);
    const err = await expectDomainError(book(await makeCustomer(), pickupBooking(variant())), "SETTINGS_INCOMPLETE");
    const missing = (err.details as { missing: string[] }).missing;
    expect(missing).toContain("buffers.afterHours");
    // Owner 30.11 (D-062): no separate «підготовка перед видачею» — only the cleaning time is required.
    expect(missing).not.toContain("buffers.beforeHours");
  });

  it("respects minimum rental days and lead time", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { minDays: 3 });
    await expectDomainError(book(await makeCustomer(), pickupBooking(variant())), "RENTAL_TOO_SHORT");
    const b = await makeCostume(owner);
    await expectDomainError(
      book(await makeCustomer(), pickupBooking(b.variant(), { pickupAt: "2026-12-01T15:00", returnAt: "2026-12-02T15:00" })),
      "TOO_SOON",
    );
  });

  it("checkAvailability mirrors the booking rules without locking", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { units: 2 });
    const res = await checkAvailability({
      items: [{ variantId: variant(), quantity: 2 }], deliveryMethod: "PICKUP",
      pickupAt: "2026-12-10T10:00", returnAt: "2026-12-12T10:00",
    }, { now: NOW });
    expect(res.available).toBe(true);
    expect(res.billableDays).toBe(2);
  });

  it("staff can book for a customer; customers cannot book drafts", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, product } = await makeCostume(owner);
    await db().product.update({ where: { id: product.id }, data: { status: "DRAFT" } });
    const customer = await makeCustomer();
    await expectDomainError(book(customer, pickupBooking(variant())), "NOT_FOUND");
    const res = await createBooking(owner, { ...pickupBooking(variant()), customerId: customer.customerId, source: "ADMIN" }, { now: NOW });
    expect(res.number).toBe("R-2026-000001");
  });

  it("prepayment hold is set only when the owner enabled the policy", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { units: 2 });
    const r1 = await book(await makeCustomer(), pickupBooking(variant()));
    expect((await db().booking.findUniqueOrThrow({ where: { id: r1.bookingId } })).holdExpiresAt).toBeNull();
    await updateSettings(owner, { prepayment: { enabled: true, holdMinutes: 30 } });
    const r2 = await book(await makeCustomer(), { ...pickupBooking(variant()), idempotencyKey: randomUUID() });
    const b2 = await db().booking.findUniqueOrThrow({ where: { id: r2.bookingId } });
    expect(b2.holdExpiresAt!.getTime()).toBe(NOW.getTime() + 30 * 60_000);
    expect(b2.status).toBe("RESERVED");
  });
});
