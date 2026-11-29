import { beforeEach, describe, expect, it } from "vitest";
import {
  cancelBooking, changeBookingDates, changeBookingItems, expireUnpaidHolds, reassignUnit, transitionBooking,
} from "@/server/services/booking";
import { recordPayment } from "@/server/services/ledger";
import { startMaintenance } from "@/server/services/inventory";
import { updateSettings } from "@/server/services/settings";
import {
  NOW, book, configure, db, expectDomainError, hoursAfter, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb,
} from "./helpers";

describe("booking changes (SPEC §23)", () => {
  beforeEach(resetDb);

  it("#8 customer cancels: units released, history and charges reversed, others can book", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const customer = await makeCustomer();
    const { bookingId } = await book(customer, pickupBooking(variant()));
    const res = await cancelBooking(customer, { bookingId, reason: "plans changed" }, { now: NOW });
    expect(res.status).toBe("CANCELLED");
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId }, include: { statusHistory: { orderBy: { createdAt: "asc" } } } });
    expect(b.statusHistory.map((h) => [h.fromStatus, h.toStatus])).toEqual([[null, "RESERVED"], ["RESERVED", "CANCELLED"]]);
    expect(b.statusHistory[1]!.actorType).toBe("CUSTOMER");
    expect(await db().unitAllocation.count({ where: { active: true } })).toBe(0);
    const entries = await db().ledgerEntry.findMany({ where: { bookingId } });
    expect(entries.reduce((s, e) => s + (e.type === "RENT_CHARGE" || e.type === "CHARGE_ADJUSTMENT" ? e.amount : 0), 0)).toBe(0);
    await book(await makeCustomer(), pickupBooking(variant()));
    // Another customer cannot cancel someone else's booking.
    await expectDomainError(cancelBooking(await makeCustomer(), { bookingId, reason: "x1" }), "NOT_FOUND");
  });

  it("#8b customers cannot cancel once preparation started", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const customer = await makeCustomer();
    const { bookingId } = await book(customer, pickupBooking(variant()));
    await transitionBooking(owner, { bookingId, to: "PREPARING" }, { now: NOW });
    await expectDomainError(cancelBooking(customer, { bookingId, reason: "late" }), "INVALID_TRANSITION");
    await cancelBooking(owner, { bookingId, reason: "staff cancel" }, { now: NOW });
    const unit = await db().costumeUnit.findFirstOrThrow();
    expect(unit.state).toBe("AVAILABLE"); // RESERVED unit released
  });

  it("#9 admin changes dates: re-checked atomically, rent re-priced", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { dayPrice: 80_000 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant())); // 10–12.12
    await book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-20T10:00", returnAt: "2026-12-21T10:00" }));
    // Conflicting new dates → rejected, the original reservation is untouched.
    await expectDomainError(
      changeBookingDates(owner, { bookingId, pickupAt: "2026-12-19T10:00", returnAt: "2026-12-20T10:00" }, { now: NOW }),
      "UNAVAILABLE",
    );
    let b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.pickupAt!.toISOString()).toBe("2026-12-10T08:00:00.000Z");
    expect(await db().unitAllocation.count({ where: { active: true } })).toBe(2);
    // Free dates → OK, 3 days instead of 2.
    const res = await changeBookingDates(owner, { bookingId, pickupAt: "2026-12-14T10:00", returnAt: "2026-12-17T10:00" }, { now: NOW });
    expect(res).toMatchObject({ billableDays: 3, rentAmount: 240_000, rentDiff: 80_000 });
    b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.startDate.toISOString().slice(0, 10)).toBe("2026-12-14");
    const adj = await db().ledgerEntry.findFirstOrThrow({ where: { bookingId, type: "CHARGE_ADJUSTMENT" } });
    expect(adj.amount).toBe(80_000);
    expect(await db().notification.count({ where: { templateKey: "booking.dates_changed" } })).toBe(1);
  });

  it("#9b active rental can be extended only at the end and only on the same unit", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { units: 2 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    for (const to of ["PREPARING", "READY_TO_SHIP", "RENTAL_ACTIVE"] as const) {
      await transitionBooking(owner, { bookingId, to }, { now: NOW });
    }
    await expectDomainError(
      changeBookingDates(owner, { bookingId, pickupAt: "2026-12-09T10:00" }, { now: NOW }),
      "VALIDATION",
    );
    const res = await changeBookingDates(owner, { bookingId, returnAt: "2026-12-13T10:00" }, { now: NOW });
    expect(res.billableDays).toBe(3);
  });

  it("#10 admin reassigns a physical unit; busy target is refused", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner, { units: 3 });
    const [u1, u2, u3] = units.ONE!;
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await book(await makeCustomer(), pickupBooking(variant())); // takes the 2nd unit
    const slot = await db().bookingItemUnit.findFirstOrThrow({ where: { bookingItem: { bookingId } } });
    expect(slot.unitId).toBe(u1);
    await expectDomainError(reassignUnit(owner, { bookingItemUnitId: slot.id, targetUnitId: u2! }, { now: NOW }), "UNAVAILABLE");
    const res = await reassignUnit(owner, { bookingItemUnitId: slot.id, targetUnitId: u3! }, { now: NOW });
    expect(res.unitId).toBe(u3);
    const active = await db().unitAllocation.findMany({ where: { active: true, bookingItemUnitId: slot.id } });
    expect(active.map((a) => a.unitId)).toEqual([u3]);
    expect(await db().auditLog.count({ where: { action: "booking.unit_reassigned" } })).toBe(1);
  });

  it("#10b a unit going to repair moves its future bookings to a free unit automatically", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner, { units: 2 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    const res = await startMaintenance(owner, { unitId: units.ONE![0]!, type: "REPAIR", expectedReadyAt: new Date("2026-12-20T00:00:00Z") }, { now: NOW });
    expect(res.relocation.reassigned).toHaveLength(1);
    const slot = await db().bookingItemUnit.findFirstOrThrow({ where: { bookingItem: { bookingId } } });
    expect(slot.unitId).toBe(units.ONE![1]);
  });

  it("changing the composition before hand-over is atomic and re-priced", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const a = await makeCostume(owner, { dayPrice: 80_000, deposit: 200_000 });
    const b = await makeCostume(owner, { dayPrice: 50_000, deposit: 100_000 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(a.variant()));
    const res = await changeBookingItems(owner, {
      bookingId, items: [{ variantId: a.variant(), quantity: 1 }, { variantId: b.variant(), quantity: 1 }],
    }, { now: NOW });
    expect(res).toMatchObject({ rentAmount: 260_000, depositAmount: 300_000, rentDiff: 100_000 });
    expect(await db().unitAllocation.count({ where: { active: true } })).toBe(2);
    await expectDomainError(
      changeBookingItems(owner, { bookingId, items: [{ variantId: b.variant(), quantity: 2 }] }, { now: NOW }),
      "UNAVAILABLE",
    );
    expect(await db().unitAllocation.count({ where: { active: true } })).toBe(2); // rolled back
  });

  it("#20 invalid status transitions are refused", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await expectDomainError(transitionBooking(owner, { bookingId, to: "RETURNED" }, { now: NOW }), "INVALID_TRANSITION");
    await transitionBooking(owner, { bookingId, to: "PREPARING" }, { now: NOW });
    await transitionBooking(owner, { bookingId, to: "READY_TO_SHIP" }, { now: NOW });
    await expectDomainError(transitionBooking(owner, { bookingId, to: "SHIPPED_TO_CUSTOMER" }, { now: NOW }), "INVALID_TRANSITION");
  });

  it("#21 unpaid hold expires: units released, exactly one notification; paid bookings stay", async () => {
    const owner = await makeOwner();
    await configure(owner, { prepayment: { enabled: true, holdMinutes: 30 } });
    const { variant } = await makeCostume(owner, { units: 2 });
    const unpaid = await book(await makeCustomer(), pickupBooking(variant()));
    const paid = await book(await makeCustomer(), pickupBooking(variant()));
    await recordPayment(owner, { bookingId: paid.bookingId, amount: 50_000, method: "CASH" });
    expect((await db().booking.findUniqueOrThrow({ where: { id: paid.bookingId } })).holdExpiresAt).toBeNull();
    expect(await expireUnpaidHolds({ now: hoursAfter(NOW, 0.4) })).toEqual([]); // 24 min: not yet
    const expired = await expireUnpaidHolds({ now: hoursAfter(NOW, 1) });
    expect(expired).toEqual([unpaid.bookingId]);
    expect(await expireUnpaidHolds({ now: hoursAfter(NOW, 2) })).toEqual([]);
    const b = await db().booking.findUniqueOrThrow({ where: { id: unpaid.bookingId } });
    expect(b.status).toBe("CANCELLED");
    expect(b.cancelReason).toBe("hold_expired");
    expect(await db().notification.count({ where: { templateKey: "booking.hold_expired" } })).toBe(1);
    expect((await db().booking.findUniqueOrThrow({ where: { id: paid.bookingId } })).status).toBe("RESERVED");
  });

  it("disabling the prepayment policy does not invent a term", async () => {
    const owner = await makeOwner();
    await configure(owner);
    await expectDomainError(updateSettings(owner, { prepayment: { enabled: true } }), "VALIDATION");
  });
});
