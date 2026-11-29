import { beforeEach, describe, expect, it } from "vitest";
import { markOverdueBookings, transitionBooking } from "@/server/services/booking";
import { addWaybill } from "@/server/services/delivery";
import {
  getFinanceSummary, recordDepositReceived, recordPayment, refundDeposit, reverseEntry, withholdDeposit,
} from "@/server/services/ledger";
import { inspectUnit } from "@/server/services/returns";
import { updateSettings } from "@/server/services/settings";
import {
  NOW, book, configure, db, expectDomainError, hoursAfter, makeCostume, makeCustomer, makeOwner, makeStaff,
  npBooking, pickupBooking, resetDb,
} from "./helpers";

const T = (iso: string) => new Date(iso);

async function runPickupUntilActive(owner: Awaited<ReturnType<typeof makeOwner>>, bookingId: string) {
  for (const to of ["PREPARING", "READY_TO_SHIP", "RENTAL_ACTIVE"] as const) {
    await transitionBooking(owner, { bookingId, to, at: T("2026-12-10T08:00:00Z") }, { now: NOW });
  }
}

describe("rental lifecycle and money (SPEC §23)", () => {
  beforeEach(resetDb);

  it("#11 late return → OVERDUE and the configured penalty", async () => {
    const owner = await makeOwner();
    await configure(owner, { rental: { overduePenalty: { mode: "FIXED_PER_DAY", amountPerDay: 10_000 } } });
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant())); // return 12.12 10:00 Kyiv
    await runPickupUntilActive(owner, bookingId);
    expect(await markOverdueBookings({ now: T("2026-12-12T07:59:00Z") })).toEqual([]);
    expect(await markOverdueBookings({ now: T("2026-12-12T09:00:00Z") })).toEqual([bookingId]);
    expect(await markOverdueBookings({ now: T("2026-12-12T10:00:00Z") })).toEqual([]); // once
    const res = await transitionBooking(owner, { bookingId, to: "RETURNED", at: T("2026-12-13T14:00:00Z") }, { now: NOW });
    expect(res.penalty).toMatchObject({ lateDays: 2, amount: 20_000 });
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.status).toBe("RETURNED");
    expect(await db().notification.count({ where: { templateKey: "booking.overdue" } })).toBe(1);
    expect((await db().costumeUnit.findFirstOrThrow()).state).toBe("AWAITING_INSPECTION"); // not available yet
  });

  it("#11b late return without a configured penalty charges nothing automatically", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await runPickupUntilActive(owner, bookingId);
    const res = await transitionBooking(owner, { bookingId, to: "RETURNED", at: T("2026-12-14T10:00:00Z") }, { now: NOW });
    expect(res.penalty).toBeNull();
  });

  it("#12 deposit partially refunded; cannot refund more than held", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner, { deposit: 200_000 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await recordDepositReceived(owner, { bookingId, amount: 200_000, method: "CASH" });
    const r = await refundDeposit(owner, { bookingId, amount: 150_000, method: "CARD_TRANSFER" });
    expect(r.balances.depositHeld).toBe(50_000);
    let b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.depositStatus).toBe("PARTIALLY_REFUNDED");
    expect(b.paymentStatus).toBe("UNPAID"); // independent of the deposit
    await expectDomainError(refundDeposit(owner, { bookingId, amount: 60_000, method: "CASH" }), "AMOUNT_EXCEEDS_BALANCE");
    await refundDeposit(owner, { bookingId, amount: 50_000, method: "CASH" });
    b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.depositStatus).toBe("REFUNDED");
  });

  it("#13 + #23 deposit withheld for damage; it is not rent revenue", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner, { deposit: 200_000, dayPrice: 80_000 });
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await recordPayment(owner, { bookingId, amount: 160_000, method: "CASH" });
    await recordDepositReceived(owner, { bookingId, amount: 200_000, method: "CASH" });
    await runPickupUntilActive(owner, bookingId);
    await transitionBooking(owner, { bookingId, to: "RETURNED", at: T("2026-12-12T08:00:00Z") }, { now: NOW });
    const insp = await inspectUnit(owner, {
      bookingId, unitId: units.ONE![0]!, completenessOk: true, isDirty: false, isDamaged: true,
      damageDescription: "broken zipper", outcome: "REPAIR",
    }, { now: T("2026-12-12T09:00:00Z") });
    expect(insp.completed).toBe(true);
    await expectDomainError(withholdDeposit(owner, { bookingId, amount: 50_000, reason: "" }), "VALIDATION"); // reason is mandatory
    const w = await withholdDeposit(owner, { bookingId, amount: 200_000, reason: "damage: broken zipper" });
    expect(w.balances.depositHeld).toBe(0);
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    expect(b.depositStatus).toBe("WITHHELD");
    expect(b.paymentStatus).toBe("PAID");
    expect(b.status).toBe("COMPLETED");
    expect(await db().damageReport.count()).toBe(1);
    const unit = await db().costumeUnit.findUniqueOrThrow({ where: { id: units.ONE![0]! } });
    expect(unit.state).toBe("REPAIR");
    const summary = await getFinanceSummary(owner, { from: T("2026-11-01T00:00:00Z"), to: T("2027-01-01T00:00:00Z") });
    expect(summary).toMatchObject({
      rentRevenue: 160_000, paymentsReceived: 160_000, depositsReceived: 200_000, depositsWithheld: 200_000, depositsRefunded: 0,
    });
  });

  it("#14 pickup works end-to-end without any waybill", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await expectDomainError(addWaybill(owner, { bookingId, direction: "OUTBOUND", number: "20450000000000" }), "NOT_ALLOWED_FOR_METHOD");
    await runPickupUntilActive(owner, bookingId);
    await transitionBooking(owner, { bookingId, to: "RETURNED", at: T("2026-12-12T07:00:00Z") }, { now: NOW });
    await inspectUnit(owner, {
      bookingId, unitId: units.ONE![0]!, completenessOk: true, isDirty: false, isDamaged: false, outcome: "READY",
    }, { now: NOW });
    const b = await db().booking.findUniqueOrThrow({ where: { id: bookingId }, include: { delivery: true } });
    expect(b.status).toBe("COMPLETED");
    expect(b.delivery).toMatchObject({ method: "PICKUP", status: "HANDED_OVER", returnStatus: "RECEIVED", pickupAddress: "Kyiv, test address 1" });
    expect((await db().costumeUnit.findFirstOrThrow()).state).toBe("AVAILABLE");
  });

  it("#15 Nova Poshta with outbound and return waybills (idempotent entry)", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant, units } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), npBooking(variant()));
    await transitionBooking(owner, { bookingId, to: "PREPARING" }, { now: NOW });
    await transitionBooking(owner, { bookingId, to: "READY_TO_SHIP" }, { now: NOW });
    await expectDomainError(transitionBooking(owner, { bookingId, to: "SHIPPED_TO_CUSTOMER" }, { now: NOW }), "WAYBILL_REQUIRED");
    const w1 = await addWaybill(owner, { bookingId, direction: "OUTBOUND", number: "20450000000001" });
    const w1again = await addWaybill(owner, { bookingId, direction: "OUTBOUND", number: "20450000000001" });
    expect(w1again).toEqual({ waybillId: w1.waybillId, created: false });
    for (const to of ["SHIPPED_TO_CUSTOMER", "DELIVERED_TO_CUSTOMER", "RENTAL_ACTIVE"] as const) {
      await transitionBooking(owner, { bookingId, to }, { now: NOW });
    }
    await expectDomainError(transitionBooking(owner, { bookingId, to: "RETURN_SHIPPED" }, { now: NOW }), "WAYBILL_REQUIRED");
    await addWaybill(owner, { bookingId, direction: "RETURN", number: "20450000000002" });
    await transitionBooking(owner, { bookingId, to: "RETURN_SHIPPED", at: T("2026-12-22T12:00:00Z") }, { now: NOW });
    await transitionBooking(owner, { bookingId, to: "RETURNED", at: T("2026-12-23T12:00:00Z") }, { now: NOW });
    await inspectUnit(owner, {
      bookingId, unitId: units.ONE![0]!, completenessOk: true, isDirty: true, isDamaged: false, outcome: "CLEANING",
      expectedReadyAt: T("2026-12-25T10:00:00Z"),
    }, { now: T("2026-12-23T13:00:00Z") });
    const d = await db().delivery.findUniqueOrThrow({ where: { bookingId }, include: { waybills: true } });
    expect(d.waybills.map((w) => [w.direction, w.number]).sort()).toEqual([
      ["OUTBOUND", "20450000000001"], ["RETURN", "20450000000002"],
    ]);
    expect(d).toMatchObject({ status: "DELIVERED", returnStatus: "RECEIVED", recipientPhone: "+380671234567" });
    const unit = await db().costumeUnit.findFirstOrThrow();
    expect(unit.state).toBe("CLEANING");
    expect(unit.readyAt!.toISOString()).toBe("2026-12-25T10:00:00.000Z");
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("COMPLETED");
  });

  it("preparation refuses units that are not physically ready (no re-issue)", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const first = await book(await makeCustomer(), pickupBooking(variant()));
    const second = await book(await makeCustomer(), pickupBooking(variant(), { pickupAt: "2026-12-20T10:00", returnAt: "2026-12-21T10:00" }));
    await runPickupUntilActive(owner, first.bookingId);
    await expectDomainError(transitionBooking(owner, { bookingId: second.bookingId, to: "PREPARING" }, { now: NOW }), "UNIT_NOT_READY");
  });

  it("financial journal is append-only; corrections are reversals", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    const pay = await recordPayment(owner, { bookingId, amount: 160_000, method: "CASH", idempotencyKey: "pay-key-0001" });
    const again = await recordPayment(owner, { bookingId, amount: 160_000, method: "CASH", idempotencyKey: "pay-key-0001" });
    expect(again).toMatchObject({ entryId: pay.entryId, replayed: true });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).paymentStatus).toBe("PAID");
    await expect(db().ledgerEntry.update({ where: { id: pay.entryId }, data: { amount: 1 } })).rejects.toThrow();
    await expect(db().ledgerEntry.delete({ where: { id: pay.entryId } })).rejects.toThrow();
    await reverseEntry(owner, { entryId: pay.entryId, reason: "entered twice by mistake" });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).paymentStatus).toBe("UNPAID");
    await expectDomainError(reverseEntry(owner, { entryId: pay.entryId, reason: "again please" }), "CONFLICT");
  });

  it("staff may record payments but not withhold deposits unless granted finance", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    const staff = await makeStaff();
    await recordDepositReceived(staff, { bookingId, amount: 200_000, method: "CASH" });
    await expectDomainError(withholdDeposit(staff, { bookingId, amount: 1_000, reason: "stain" }), "FORBIDDEN");
    const finance = await makeStaff(["finance"]);
    await withholdDeposit(finance, { bookingId, amount: 1_000, reason: "stain" });
    await expectDomainError(updateSettings(staff, { buffers: { beforeHours: 1 } }), "FORBIDDEN");
  });

  it("returns on time are not penalised", async () => {
    const owner = await makeOwner();
    await configure(owner, { rental: { overduePenalty: { mode: "FIXED_PER_DAY", amountPerDay: 10_000 } } });
    const { variant } = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(variant()));
    await runPickupUntilActive(owner, bookingId);
    const res = await transitionBooking(owner, { bookingId, to: "RETURNED", at: hoursAfter(T("2026-12-12T08:00:00Z"), 0) }, { now: NOW });
    expect(res.penalty).toBeNull();
  });
});
