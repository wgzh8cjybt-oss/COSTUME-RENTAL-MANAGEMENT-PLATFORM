import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getPanelBooking, performPanelAction } from "@/server/services/admin-panel";
import { checkout } from "@/server/services/booking";
import { updateProduct } from "@/server/services/catalog";
import { addWaybill } from "@/server/services/delivery";
import { recordPayment } from "@/server/services/ledger";
import { getSettings, updateSettings } from "@/server/services/settings";
import { buildWaybillDraft } from "@/server/services/waybill-draft";
import { book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, npBooking, NOW, pickupBooking, resetDb } from "./helpers";

/**
 * Where waybills are made (owner 01.12.2026, D-069): the order card gathers every field of the Nova
 * Poshta form from the order and the owner's settings. Unknown values stay empty and are listed;
 * without the API the panel says so honestly.
 */

const SENDER = { senderName: "ФОП Тестовий Відправник", senderPhone: "+380501112233", senderCity: "Київ", senderWarehouse: "Відділення №5", payer: "RECIPIENT" as const };

const savedKey = process.env.NOVA_POSHTA_API_KEY;
afterEach(() => {
  if (savedKey === undefined) delete process.env.NOVA_POSHTA_API_KEY;
  else process.env.NOVA_POSHTA_API_KEY = savedKey;
});

describe("Nova Poshta waybill draft (D-069)", () => {
  beforeEach(async () => {
    await resetDb();
    delete process.env.NOVA_POSHTA_API_KEY;
  });

  it("rental: recipient from the order, dates from the settings, deposit as declared value; missing sender data is listed, not guessed", async () => {
    const owner = await makeOwner();
    await configure(owner); // 1 day to the customer, 1 day back
    const costume = await makeCostume(owner, { units: 2, deposit: 150_000, sizes: ["L"] });
    const { bookingId } = await book(await makeCustomer(), { ...npBooking(costume.variant("L")), items: [{ variantId: costume.variant("L"), quantity: 2 }] });

    const staff = await makeStaff();
    const draft = (await getPanelBooking(staff, bookingId)).waybillDraft!;
    expect(draft).toMatchObject({
      kind: "RENTAL",
      sendDate: "2026-12-19", // start 20.12 minus 1 day in transit
      recipient: { name: "Олена Тест", phone: "+380671234567", city: "Київ", warehouse: "Відділення №1" },
      sender: { name: null, phone: null, city: null, warehouse: null },
      parcel: { description: "Карнавальні костюми", pieces: 2, declaredValue: 300_000, declaredFrom: "DEPOSIT" },
      payer: null,
      returnTrip: { sendBy: "2026-12-22" },
      waybills: { outbound: null, return: null },
      api: "NO_KEY",
    });
    expect(draft.parcel.contents).toEqual([{ name: expect.stringMatching(/^Костюм /), size: "L", quantity: 2, units: expect.arrayContaining([expect.stringMatching(/-00[12]$/)]) }]);
    expect(draft.missing).toEqual(["sender.name", "sender.phone", "sender.city", "sender.warehouse", "payer", "parcel.weight", "parcel.seats"]);
    expect(draft.parcel).toMatchObject({ weightG: null, seats: null });
    expect(draft.unpaid.charge).toBeGreaterThan(0);
    expect(draft.unpaid.deposit).toBe(300_000);

    // The owner fills the sender in «Налаштування»; the TTN number typed by hand shows up in the draft.
    await updateSettings(owner, { novaPoshta: SENDER });
    await addWaybill(staff, { bookingId, direction: "OUTBOUND", number: "20450000000001" });
    // Whoever packs the parcel types its weight and seats (D-072); the same values again change nothing.
    expect(await performPanelAction(staff, bookingId, { type: "parcel", weightG: 1_500, seats: 1 })).toEqual({});
    expect(await performPanelAction(staff, bookingId, { type: "parcel", weightG: 1_500, seats: 1 })).toEqual({ note: "unchanged" });
    await expectDomainError(performPanelAction(staff, bookingId, { type: "parcel", weightG: 0, seats: 1 }), "VALIDATION");
    await expectDomainError(performPanelAction(staff, bookingId, { type: "parcel", weightG: 1_000, seats: 0 }), "VALIDATION");
    expect(await db().auditLog.count({ where: { action: "delivery.parcel" } })).toBe(1);
    const filled = (await getPanelBooking(staff, bookingId)).waybillDraft!;
    expect(filled.missing).toEqual([]);
    expect(filled.parcel).toMatchObject({ weightG: 1_500, seats: 1 });
    expect(filled.sender).toEqual({ name: SENDER.senderName, phone: SENDER.senderPhone, city: "Київ", warehouse: "Відділення №5" });
    expect(filled.returnTrip!.to).toEqual(filled.sender);
    expect(filled.payer).toBe("RECIPIENT");
    expect(filled.waybills.outbound).toBe("20450000000001");

    // A key in the environment is reported honestly: not checked yet, so nothing is created through it (D-078).
    process.env.NOVA_POSHTA_API_KEY = "test-key-not-real";
    expect((await getPanelBooking(staff, bookingId)).waybillDraft!.api).toBe("NOT_CHECKED");
  });

  it("purchase: the price is the declared value, nothing comes back; pickup and finished orders have no draft", async () => {
    const owner = await makeOwner();
    await configure(owner, { novaPoshta: SENDER });
    const costume = await makeCostume(owner, { units: 2 });
    await updateProduct(owner, { productId: costume.product.id, patch: { salePrice: 250_000 } });
    const customer = await makeCustomer();
    const res = await checkout(customer, {
      idempotencyKey: randomUUID(), deliveryMethod: "NOVA_POSHTA", purchaseItems: [{ variantId: costume.variant(), quantity: 1 }],
      contactName: "Олена", contactPhone: "0671234567",
      novaPoshta: { recipientName: "Олена Покупець", recipientPhone: "0671234567", city: "Львів", warehouse: "Поштомат №7" },
    }, { now: NOW });
    const saleId = res.orders[0]!.bookingId;
    const draft = (await getPanelBooking(owner, saleId)).waybillDraft!;
    expect(draft).toMatchObject({
      kind: "SALE", sendDate: "2026-12-01", // ordered today, handed over in 1 day → leaves today
      parcel: { description: "Карнавальний костюм", pieces: 1, declaredValue: 250_000, declaredFrom: "SALE" },
      returnTrip: null, unpaid: { charge: 250_000, deposit: 0 }, missing: ["parcel.weight", "parcel.seats"],
    });
    await recordPayment(owner, { bookingId: saleId, amount: 250_000, method: "CASH", idempotencyKey: randomUUID() });
    expect((await getPanelBooking(owner, saleId)).waybillDraft!.unpaid).toEqual({ charge: 0, deposit: 0 });

    const pickup = await book(customer, pickupBooking(costume.variant()));
    expect((await getPanelBooking(owner, pickup.bookingId)).waybillDraft).toBeNull();
    // A pickup order has no parcel.
    await expectDomainError(performPanelAction(owner, pickup.bookingId, { type: "parcel", weightG: 1_000, seats: 1 }), "NOT_ALLOWED_FOR_METHOD");
  });

  it("settings: the sender phone must be a Ukrainian number; staff cannot change the sender", async () => {
    const owner = await makeOwner();
    await configure(owner);
    await expectDomainError(updateSettings(owner, { novaPoshta: { senderPhone: "12345" } }), "VALIDATION");
    await expectDomainError(updateSettings(await makeStaff(), { novaPoshta: SENDER }), "FORBIDDEN");
    await updateSettings(owner, { novaPoshta: SENDER });
    expect((await getSettings()).novaPoshta).toMatchObject({ ...SENDER, enabled: true, outboundTransitDays: 1 });
  });

  it("the draft builder never invents: no transit days → no send date, zero deposit → declared value to fill in", () => {
    const draft = buildWaybillDraft(
      {
        kind: "RENTAL", startDate: new Date("2026-12-20"), endDate: new Date("2026-12-21"), contactName: "Олена", contactPhone: "+380671234567",
        depositAmount: 0, saleAmount: 0,
        items: [{ quantity: 1, product: { name: { uk: "Ельза" } }, variant: { sizeLabel: "S" }, units: [] }],
        delivery: { recipientName: "Олена", recipientPhone: "+380671234567", city: "Київ", warehouse: null, parcelWeightG: null, parcelSeats: null, waybills: [] },
      },
      {
        enabled: true, outboundTransitDays: null, returnTransitDays: null, senderName: null, senderPhone: null, senderCity: null, senderWarehouse: null, payer: null,
        codMethod: null, senderCounterpartyRef: null, senderContactRef: null, senderCityRef: null, senderWarehouseRef: null,
        returnRecipientCounterpartyRef: null, returnRecipientContactRef: null, apiCheckedAt: null, apiCheckError: null,
      },
      { charged: 0, netPaid: 0, depositReceived: 0 },
      "NO_KEY",
    );
    expect(draft.sendDate).toBeNull();
    expect(draft.parcel.declaredValue).toBeNull();
    expect(draft.missing).toEqual(expect.arrayContaining(["recipient.warehouse", "declaredValue", "sendDate", "payer"]));
    expect(draft.parcel.contents).toEqual([{ name: "Ельза", size: "S", quantity: 1, units: [] }]);
  });
});
