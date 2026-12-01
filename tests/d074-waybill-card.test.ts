import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cardButtons } from "@/bots/admin/card";
import { setStorageOverride, type ObjectStorage } from "@/server/integrations/storage";
import { getAdminBooking } from "@/server/services/admin-queries";
import { getPanelBooking, listTtnCards, performPanelAction } from "@/server/services/admin-panel";
import { cancelBooking } from "@/server/services/booking";
import { getCustomerCard } from "@/server/services/customers";
import { updateSettings } from "@/server/services/settings";
import { applyOwnerPriceSheets, importStarterCatalog, publishStarterAtZero } from "@/server/services/starter-catalog";
import { listProducts } from "@/server/services/storefront";
import { updateProduct } from "@/server/services/catalog";
import { book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, npBooking, pickupBooking, resetDb } from "./helpers";

/**
 * The TTN card (D-074, owner 01.12.2026): what the customer typed at checkout flows into it, staff complete
 * it in a form, it opens from the client card and the admin bot; the number comes later with the API key.
 */

const card = (over: Record<string, unknown> = {}) => ({
  type: "waybillCard" as const,
  recipientName: "Шевченко Олена Петрівна", recipientPhone: "067 765 43 21", city: "Львів", warehouse: "Відділення №12",
  description: null, declaredValue: null, payer: null, sendDate: null, weightG: 1_500, seats: 1, ...over,
});

const savedBase = process.env.APP_BASE_URL;
afterEach(() => {
  if (savedBase === undefined) delete process.env.APP_BASE_URL;
  else process.env.APP_BASE_URL = savedBase;
  setStorageOverride(undefined);
});

describe("TTN card (D-074)", () => {
  beforeEach(resetDb);

  async function npOrder() {
    const owner = await makeOwner();
    await configure(owner, { novaPoshta: { payer: "RECIPIENT" } });
    const costume = await makeCostume(owner, { deposit: 200_000, units: 2 });
    const customer = await makeCustomer();
    const { bookingId, number } = await book(customer, npBooking(costume.variant()));
    return { owner, customer, bookingId, number, costume };
  }

  it("the customer's checkout data is already in the card; staff correct and complete it, the card shows exactly that", async () => {
    const { bookingId } = await npOrder();
    const staff = await makeStaff();
    let d = (await getPanelBooking(staff, bookingId)).waybillDraft!;
    expect(d.recipient).toEqual({ name: "Олена Тест", phone: "+380671234567", city: "Київ", warehouse: "Відділення №1" }); // from «Ваші дані»
    expect(d.edited).toEqual({ description: false, declaredValue: false, payer: false, sendDate: false });

    await db().delivery.update({ where: { bookingId }, data: { cityRef: "ref-city", warehouseRef: "ref-wh" } });
    expect(await performPanelAction(staff, bookingId, card({
      description: "Костюм динозавра", declaredValue: 300_000, payer: "SENDER", sendDate: "2026-12-18",
    }))).toEqual({});
    d = (await getPanelBooking(staff, bookingId)).waybillDraft!;
    expect(d.recipient).toEqual({ name: "Шевченко Олена Петрівна", phone: "+380677654321", city: "Львів", warehouse: "Відділення №12" });
    expect(d).toMatchObject({
      sendDate: "2026-12-18", payer: "SENDER",
      parcel: { description: "Костюм динозавра", declaredValue: 300_000, declaredFrom: "FORM", weightG: 1_500, seats: 1 },
      edited: { description: true, declaredValue: true, payer: true, sendDate: true },
    });
    // The order itself uses the corrected recipient (one source); the old Nova Poshta references are dropped.
    expect(await db().delivery.findUniqueOrThrow({ where: { bookingId } })).toMatchObject({ recipientName: "Шевченко Олена Петрівна", cityRef: null, warehouseRef: null });

    // Saving the same again changes nothing; back to the defaults → nothing stays «typed».
    expect(await performPanelAction(staff, bookingId, card({ description: "Костюм динозавра", declaredValue: 300_000, payer: "SENDER", sendDate: "2026-12-18" }))).toEqual({ note: "unchanged" });
    await performPanelAction(staff, bookingId, card({ description: "Карнавальний костюм", declaredValue: 200_000, payer: "RECIPIENT", sendDate: "2026-12-19" }));
    d = (await getPanelBooking(staff, bookingId)).waybillDraft!;
    expect(d.edited).toEqual({ description: false, declaredValue: false, payer: false, sendDate: false });
    expect(await db().delivery.findUniqueOrThrow({ where: { bookingId } })).toMatchObject({
      waybillDescription: null, waybillDeclaredValue: null, waybillPayer: null, waybillSendDate: null,
    });
    expect(await db().auditLog.count({ where: { action: "delivery.waybill_card" } })).toBe(2);
  });

  it("refuses what the TTN cannot take: a non-Ukrainian phone, a past date, a pickup order, a closed order", async () => {
    const { bookingId, customer, costume, owner } = await npOrder();
    await expectDomainError(performPanelAction(owner, bookingId, card({ recipientPhone: "12345" })), "VALIDATION");
    const past = await expectDomainError(performPanelAction(owner, bookingId, card({ sendDate: "2020-01-01" })), "VALIDATION");
    expect(past.details).toMatchObject({ field: "sendDate" });
    await expectDomainError(performPanelAction(owner, bookingId, card({ declaredValue: 50 })), "VALIDATION");
    const pickup = await book(customer, pickupBooking(costume.variant(), { pickupAt: "2026-12-24T10:00", returnAt: "2026-12-26T10:00" }));
    await expectDomainError(performPanelAction(owner, pickup.bookingId, card()), "NOT_ALLOWED_FOR_METHOD");
    await cancelBooking(owner, { bookingId, reason: "тест" });
    await expectDomainError(performPanelAction(owner, bookingId, card()), "CONFLICT");
  });

  it("the client card shows what the customer typed at checkout and opens the TTN card; so does the admin bot", async () => {
    process.env.APP_BASE_URL = "https://panel.example.test";
    const { owner, customer, bookingId, number } = await npOrder();
    const cardData = await getCustomerCard(owner, customer.customerId);
    expect(cardData.checkout).toMatchObject({
      number, contactName: "Олена", contactPhone: "+380671234567", deliveryMethod: "NOVA_POSHTA",
      recipient: { name: "Олена Тест", phone: "+380671234567", city: "Київ", warehouse: "Відділення №1" },
    });
    expect(cardData.bookings[0]).toMatchObject({ id: bookingId, kind: "RENTAL", ttn: { number: null, filled: false } });
    await performPanelAction(owner, bookingId, card());
    await performPanelAction(owner, bookingId, { type: "waybill", direction: "OUTBOUND", number: "20450000000077" });
    expect((await getCustomerCard(owner, customer.customerId)).bookings[0]!.ttn).toEqual({ number: "20450000000077", filled: true });

    const buttons = JSON.stringify(cardButtons((await getAdminBooking(owner, bookingId))!, owner));
    expect(buttons).toContain("📦 Картка ТТН");
    expect(buttons).toContain(`https://panel.example.test/admin/orders/${bookingId}/ttn`);
  });
});

describe("TTN cards on their own: the orders tab list and the client card (D-074)", () => {
  beforeEach(resetDb);

  it("«📦 ТТН» lists Nova Poshta orders still to be sent with what each card lacks; a sent one leaves; the client card shows it ready", async () => {
    const owner = await makeOwner();
    await configure(owner, {
      novaPoshta: { payer: "RECIPIENT", senderName: "ФОП Тест", senderPhone: "+380501112233", senderCity: "Київ", senderWarehouse: "Відділення №5" },
    });
    const costume = await makeCostume(owner, { units: 3 });
    const customer = await makeCustomer();
    const np = await book(customer, npBooking(costume.variant()));
    await book(customer, pickupBooking(costume.variant(), { pickupAt: "2026-12-26T10:00", returnAt: "2026-12-27T10:00" }));

    let cards = await listTtnCards(owner);
    expect(cards).toHaveLength(1); // pickup has no TTN
    expect(cards[0]).toMatchObject({ id: np.bookingId, number: np.number, city: "Київ", warehouse: "Відділення №1", sendDate: "2026-12-19" });
    expect(cards[0]!.missing).toEqual(["parcel.weight", "parcel.seats"]); // everything else filled by itself

    // The client card shows the same card, already filled from the checkout data.
    const client = await getCustomerCard(owner, customer.customerId);
    expect(client.ttnCard).toMatchObject({ bookingId: np.bookingId, number: np.number, draft: { recipient: { name: "Олена Тест", city: "Київ" } } });

    await performPanelAction(owner, np.bookingId, { type: "parcel", weightG: 2_000, seats: 1 });
    cards = await listTtnCards(owner);
    expect(cards[0]!.missing).toEqual([]); // ready
    await performPanelAction(owner, np.bookingId, { type: "waybill", direction: "OUTBOUND", number: "20450000000099" });
    expect(await listTtnCards(owner)).toEqual([]); // sent: nothing left to create
    await expectDomainError(listTtnCards(await makeCustomer() as never), "FORBIDDEN");
  });
});

describe("prices the owner sent in the chat (D-074)", () => {
  class MemoryStorage implements ObjectStorage {
    async put() {}
  }
  beforeEach(async () => {
    await resetDb();
    setStorageOverride(new MemoryStorage());
  });

  it("the mouse gets 500 / 900 / 1200 / 1400 once — only when it is in the catalog, never over what the owner typed", async () => {
    const owner = await makeOwner();
    // Not in the catalog yet: the sheet waits.
    expect(await applyOwnerPriceSheets()).toEqual({ filled: [] });
    expect(await db().auditLog.count({ where: { action: { startsWith: "catalog.owner_prices" } } })).toBe(0);

    await importStarterCatalog(owner, { skus: ["INF-MOUSE-01"] });
    expect(await applyOwnerPriceSheets()).toEqual({ filled: ["INF-MOUSE-01"] });
    const mouse = await db().product.findUniqueOrThrow({ where: { sku: "INF-MOUSE-01" } });
    expect(mouse).toMatchObject({
      dayPrice: 50_000, deposit: null, status: "DRAFT",
      quantityPrices: [{ quantity: 2, dayPrice: 90_000 }, { quantity: 3, dayPrice: 120_000 }, { quantity: 4, dayPrice: 140_000 }],
    });
    expect(await applyOwnerPriceSheets()).toEqual({ filled: [] }); // once
    void updateSettings;
  });

  it("a price the owner already typed in the panel is kept; only the empty fields are filled", async () => {
    const owner = await makeOwner();
    const { created } = await importStarterCatalog(owner, { skus: ["INF-MOUSE-01"] });
    await updateProduct(owner, { productId: created[0]!.productId, patch: { dayPrice: 55_000 } });
    expect(await applyOwnerPriceSheets()).toEqual({ filled: ["INF-MOUSE-01"] });
    expect(await db().product.findUniqueOrThrow({ where: { id: created[0]!.productId } })).toMatchObject({
      dayPrice: 55_000, quantityPrices: [{ quantity: 2, dayPrice: 90_000 }, { quantity: 3, dayPrice: 120_000 }, { quantity: 4, dayPrice: 140_000 }],
    });
  });
});

describe("owner: «Показать с ценой 0 грн» (D-075)", () => {
  class MemoryStorage implements ObjectStorage {
    async put() {}
  }
  beforeEach(async () => {
    await resetDb();
    setStorageOverride(new MemoryStorage());
  });

  it("the owner's drafts go to the client catalog at 0 UAH once; a set price stays; archived ones stay archived", async () => {
    const owner = await makeOwner();
    expect(await publishStarterAtZero()).toEqual({ published: [] }); // nothing there yet: waits, not marked
    expect(await db().auditLog.count({ where: { action: "catalog.starter_publish_zero" } })).toBe(0);

    const { created } = await importStarterCatalog(owner, { skus: ["INF-MOUSE-01", "INF-FROG-01", "ADL-SANTA-01"] });
    await applyOwnerPriceSheets(); // the mouse: 500 UAH
    const santa = created.find((c) => c.sku === "ADL-SANTA-01")!.productId;
    await updateProduct(owner, { productId: santa, patch: { status: "ARCHIVED" } });

    const res = await publishStarterAtZero(new Date("2026-12-01T10:00:00Z"));
    expect(res.published.sort()).toEqual(["INF-FROG-01", "INF-MOUSE-01"]);
    expect(await db().product.findUniqueOrThrow({ where: { sku: "INF-FROG-01" } })).toMatchObject({ status: "PUBLISHED", dayPrice: 0, deposit: 0 });
    expect(await db().product.findUniqueOrThrow({ where: { sku: "INF-MOUSE-01" } })).toMatchObject({ status: "PUBLISHED", dayPrice: 50_000, deposit: 0 });
    expect((await db().product.findUniqueOrThrow({ where: { id: santa } })).status).toBe("ARCHIVED");
    expect((await listProducts({})).map((p) => p.slug).sort()).toEqual(["inf-frog-01", "inf-mouse-01"]);
    expect(await publishStarterAtZero()).toEqual({ published: [] }); // once

    // The owner then sets the real price in the panel as usual.
    const frog = await db().product.findUniqueOrThrow({ where: { sku: "INF-FROG-01" } });
    await updateProduct(owner, { productId: frog.id, patch: { dayPrice: 60_000, deposit: 150_000 } });
    expect((await listProducts({})).find((p) => p.slug === "inf-frog-01")).toMatchObject({ priceFrom: 60_000, deposit: 150_000 });
  });
});
