import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setNovaPoshtaHttp, type NpHttp } from "@/server/integrations/nova-poshta/client";
import { novaPoshtaApiStatus } from "@/server/integrations/nova-poshta/status";
import { getPanelBooking, performPanelAction } from "@/server/services/admin-panel";
import { saveWaybillCard } from "@/server/services/delivery";
import {
  cancelWaybillViaApi, checkNovaPoshtaKey, createWaybillViaApi, internetDocumentProps, NP_LEASE_MS, npPrintBySignedLink, npPrintLink,
  setNovaPoshtaSenderPoint, trackActiveWaybills,
} from "@/server/services/nova-poshta";
import { getSettings, updateSettings } from "@/server/services/settings";
import { book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, NOW, npBooking, resetDb } from "./helpers";

/**
 * Nova Poshta through the API (D-078, owner 01.12.2026: «только подготовить», «Делай по известному формату»,
 * наложенный платёж — «Да», возврат — «Создаём обратную ТТН сами»). A fake Nova Poshta answers here; the
 * real one is checked on the first key.
 */

type Call = { modelName: string; calledMethod: string; methodProperties: Record<string, unknown>; apiKey: string };

class FakeNovaPoshta {
  calls: Call[] = [];
  urls: string[] = [];
  answers = new Map<string, (p: Record<string, unknown>) => unknown>();
  fail: { error?: string; timeout?: boolean } | null = null;
  on(method: string, answer: (p: Record<string, unknown>) => unknown) {
    this.answers.set(method, answer);
    return this;
  }
  http: NpHttp = async ({ url, body }) => {
    this.urls.push(url);
    if (body === undefined) {
      return { status: 200, contentType: "application/pdf", body: new TextEncoder().encode("%PDF-1.4 ttn") };
    }
    const call = JSON.parse(body) as Call;
    this.calls.push(call);
    if (this.fail?.timeout) {
      const e = new Error("timeout");
      e.name = "TimeoutError";
      throw e;
    }
    const key = `${call.modelName}.${call.calledMethod}`;
    if (this.fail?.error && key === "InternetDocument.save") {
      return { status: 200, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ success: false, data: [], errors: [this.fail.error], errorCodes: ["20000200046"] })) };
    }
    const answer = this.answers.get(key);
    const data = answer ? answer(call.methodProperties) : [];
    return { status: 200, contentType: "application/json", body: new TextEncoder().encode(JSON.stringify({ success: true, data, errors: [], warnings: [] })) };
  };
  called(method: string) {
    return this.calls.filter((c) => `${c.modelName}.${c.calledMethod}` === method);
  }
}

const KEY = "np-test-key-0123456789";
const saved = { key: process.env.NOVA_POSHTA_API_KEY, bot: process.env.TELEGRAM_ADMIN_BOT_TOKEN };
afterEach(() => {
  setNovaPoshtaHttp(undefined);
  for (const [name, value] of [["NOVA_POSHTA_API_KEY", saved.key], ["TELEGRAM_ADMIN_BOT_TOKEN", saved.bot]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const READY_SENDER = {
  senderName: "Іваненко Марія", senderPhone: "+380671112233", senderCity: "Київ", senderWarehouse: "Відділення №5",
  payer: "RECIPIENT" as const, codMethod: "MONEY_TRANSFER" as const,
  senderCounterpartyRef: "sender-cp-ref", senderContactRef: "sender-contact-ref",
  senderCityRef: "sender-city-ref", senderWarehouseRef: "sender-wh-ref", apiCheckedAt: "2026-12-01T08:00:00.000Z",
};

describe("Nova Poshta API (D-078)", () => {
  let np: FakeNovaPoshta;
  beforeEach(async () => {
    await resetDb();
    np = new FakeNovaPoshta()
      .on("Counterparty.save", () => [{ Ref: "recipient-ref", ContactPerson: { data: [{ Ref: "recipient-contact-ref" }] } }])
      .on("InternetDocument.save", () => [{ Ref: "doc-ref-1", IntDocNumber: "20450000000001", CostOnSite: 85, EstimatedDeliveryDate: "21.12.2026" }]);
    setNovaPoshtaHttp(np.http);
  });

  async function npOrder(sender: Record<string, unknown> = READY_SENDER) {
    const owner = await makeOwner();
    await configure(owner, { novaPoshta: sender });
    const costume = await makeCostume(owner, { deposit: 200_000, units: 2 });
    const customer = await makeCustomer();
    const { bookingId, number } = await book(customer, npBooking(costume.variant()));
    return { owner, customer, bookingId, number };
  }

  /** The TTN card as staff complete it: the city and branch picked from the Nova Poshta list, weight, seats. */
  async function readyCard(owner: Awaited<ReturnType<typeof makeOwner>>, bookingId: string, over: Record<string, unknown> = {}) {
    await saveWaybillCard(owner, {
      bookingId, recipientName: "Шевченко Олена Петрівна", recipientPhone: "067 765 43 21", city: "Львів", warehouse: "Відділення №12",
      cityRef: "lviv-city-ref", warehouseRef: "lviv-wh-12-ref", weightG: 1_500, seats: 1, ...over,
    }, { now: NOW });
  }

  it("without the key nothing is called and nothing is pretended; the status says what is missing", async () => {
    delete process.env.NOVA_POSHTA_API_KEY;
    const { owner, bookingId } = await npOrder();
    await readyCard(owner, bookingId);
    expect(novaPoshtaApiStatus((await getSettings()).novaPoshta)).toBe("NO_KEY");
    await expectDomainError(createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }), "NOT_CONFIGURED");
    expect(await trackActiveWaybills({ now: NOW })).toEqual({ checked: 0, arrived: 0 });
    expect(np.calls).toHaveLength(0);
    expect((await getPanelBooking(owner, bookingId)).waybillDraft!.api).toBe("NO_KEY");
  });

  it("«Перевірити ключ» finds the sender and the contact with the owner's phone; a refusal is kept and shown", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    const owner = await makeOwner();
    await configure(owner, { novaPoshta: { senderName: "Іваненко Марія", senderPhone: "+380671112233" } });
    expect(novaPoshtaApiStatus((await getSettings()).novaPoshta)).toBe("NOT_CHECKED");
    np.on("Counterparty.getCounterparties", () => [{ Ref: "S1", Description: "ФОП Іваненко" }])
      .on("Counterparty.getCounterpartyContactPersons", () => [
        { Ref: "C1", Description: "Помічник", Phones: "380500000000" },
        { Ref: "C2", Description: "Іваненко Марія", Phones: "380671112233" },
      ]);
    expect(await checkNovaPoshtaKey(owner, { now: NOW })).toEqual({ sender: "ФОП Іваненко", contact: "Іваненко Марія", contacts: 2 });
    let s = (await getSettings()).novaPoshta;
    expect(s).toMatchObject({ senderCounterpartyRef: "S1", senderContactRef: "C2", apiCheckedAt: NOW.toISOString(), apiCheckError: null });
    expect(np.calls[0]!.apiKey).toBe(KEY);
    expect(novaPoshtaApiStatus(s)).toBe("SENDER_INCOMPLETE"); // the sender branch is not picked from the list yet

    expect(await setNovaPoshtaSenderPoint(owner, { city: "м. Київ", cityRef: "kyiv-city-ref", warehouse: "Відділення №5", warehouseRef: "kyiv-wh-5-ref" }))
      .toEqual({ status: "READY" });
    // Typing another city by hand drops the references picked from the list.
    await updateSettings(owner, { novaPoshta: { senderCity: "Ірпінь" } });
    s = (await getSettings()).novaPoshta;
    expect(s).toMatchObject({ senderCityRef: null, senderWarehouseRef: null });

    const refusing: NpHttp = async () => ({
      status: 200, contentType: "application/json",
      body: new TextEncoder().encode(JSON.stringify({ success: false, data: [], errors: ["API key expired"] })),
    });
    setNovaPoshtaHttp(refusing);
    await expectDomainError(checkNovaPoshtaKey(owner, { now: NOW }), "NP_ERROR");
    s = (await getSettings()).novaPoshta;
    expect(s.apiCheckError).toBe("API key expired");
    expect(novaPoshtaApiStatus(s)).toBe("ERROR");
    const staff = await makeStaff();
    await expectDomainError(checkNovaPoshtaKey(staff), "FORBIDDEN"); // the owner's settings
  });

  it("creates the outbound TTN from the confirmed card, with cash on delivery — once per press", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    const { owner, bookingId, number } = await npOrder();
    await readyCard(owner, bookingId, { codAmount: 250_000 });
    const staff = await makeStaff();
    let d = (await getPanelBooking(staff, bookingId)).waybillDraft!;
    expect(d.api).toBe("READY");
    expect(d.apiMissing).toEqual([]);
    expect(d.cod).toEqual({ amount: 250_000, method: "MONEY_TRANSFER", suggested: expect.any(Number) });

    const first = await createWaybillViaApi(staff, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW });
    expect(first).toMatchObject({ number: "20450000000001", created: true });
    // The customer became a Nova Poshta recipient (surname first), then the waybill was saved.
    expect(np.called("Counterparty.save")[0]!.methodProperties).toMatchObject({
      LastName: "Шевченко", FirstName: "Олена", MiddleName: "Петрівна", Phone: "380677654321", CounterpartyType: "PrivatePerson", CounterpartyProperty: "Recipient",
    });
    expect(np.called("InternetDocument.save")[0]!.methodProperties).toEqual({
      PayerType: "Recipient", PaymentMethod: "Cash", DateTime: "19.12.2026", CargoType: "Parcel", ServiceType: "WarehouseWarehouse",
      Weight: "1.5", SeatsAmount: "1", Description: "Карнавальний костюм", Cost: "2000", InfoRegClientBarcodes: number,
      Sender: "sender-cp-ref", ContactSender: "sender-contact-ref", CitySender: "sender-city-ref", SenderAddress: "sender-wh-ref", SendersPhone: "380671112233",
      Recipient: "recipient-ref", ContactRecipient: "recipient-contact-ref", CityRecipient: "lviv-city-ref", RecipientAddress: "lviv-wh-12-ref", RecipientsPhone: "380677654321",
      BackwardDeliveryData: [{ PayerType: "Recipient", CargoType: "Money", RedeliveryString: "2500" }],
    });
    const w = await db().novaPoshtaWaybill.findFirstOrThrow({ where: { delivery: { bookingId } } });
    expect(w).toMatchObject({ direction: "OUTBOUND", source: "API", number: "20450000000001", ref: "doc-ref-1", costOnSite: 8_500, isActive: true });
    expect(w.estimatedDeliveryDate!.toISOString().slice(0, 10)).toBe("2026-12-21");
    expect(await db().delivery.findUniqueOrThrow({ where: { bookingId } })).toMatchObject({
      recipientCounterpartyRef: "recipient-ref", recipientContactRef: "recipient-contact-ref", waybillLeaseAt: null,
    });

    // The same press again: the same waybill, Nova Poshta is not asked again. Another press: there is one already.
    expect(await createWaybillViaApi(staff, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW }))
      .toMatchObject({ number: "20450000000001", created: false });
    await expectDomainError(createWaybillViaApi(staff, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0002" }, { now: NOW }), "CONFLICT");
    expect(np.called("InternetDocument.save")).toHaveLength(1);
    d = (await getPanelBooking(staff, bookingId)).waybillDraft!;
    expect(d.waybills.outbound).toBe("20450000000001");
    expect(d.docs.outbound).toMatchObject({ number: "20450000000001", source: "API", costOnSite: 8_500, estimatedDeliveryDate: "2026-12-21", canCancel: true });
    expect(await db().auditLog.count({ where: { action: "delivery.np_create", success: true } })).toBe(1);
  });

  it("a refusal saves nothing; a timeout makes the next attempt look the waybill up first; one request at a time", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    const { owner, bookingId, number } = await npOrder();
    await readyCard(owner, bookingId);
    np.fail = { error: "Невірно вказано телефон одержувача" };
    const refused = await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW }).catch((e) => e);
    expect(refused).toMatchObject({ code: "NP_ERROR", message: "Невірно вказано телефон одержувача", details: { retryable: false } });
    expect(await db().novaPoshtaWaybill.count()).toBe(0);
    expect((await db().delivery.findUniqueOrThrow({ where: { bookingId } })).waybillLeaseAt).toBeNull();
    expect(await db().auditLog.count({ where: { action: "delivery.np_create", success: false } })).toBe(1);

    np.fail = { timeout: true };
    const lost = await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0002" }, { now: NOW }).catch((e) => e);
    expect(lost).toMatchObject({ code: "NP_ERROR", details: { retryable: true } });
    // Nova Poshta made it after all: the next attempt finds it by the order number instead of making a second one.
    np.fail = null;
    np.on("InternetDocument.getDocumentList", () => [
      { Ref: "other", IntDocNumber: "20450000000777", InfoRegClientBarcodes: "SOMETHING-ELSE" },
      { Ref: "doc-ref-9", IntDocNumber: "20450000000009", InfoRegClientBarcodes: number },
    ]);
    const saves = np.called("InternetDocument.save").length;
    expect(await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0003" }, { now: NOW }))
      .toMatchObject({ number: "20450000000009", created: true });
    expect(np.called("InternetDocument.save")).toHaveLength(saves);
    expect(np.called("InternetDocument.getDocumentList")[0]!.methodProperties).toMatchObject({ DateTimeFrom: "29.11.2026", DateTimeTo: "20.12.2026" });
    expect(await db().auditLog.findFirst({ where: { action: "delivery.np_create", success: true } })).toMatchObject({ data: { recovered: true } });

    // While a request is running (fresh lease) another one waits.
    const other = await npOrder();
    await readyCard(other.owner, other.bookingId);
    await db().delivery.update({ where: { bookingId: other.bookingId }, data: { waybillLeaseAt: new Date(NOW.getTime() - NP_LEASE_MS / 2) } });
    const busy = await createWaybillViaApi(owner, { bookingId: other.bookingId, direction: "OUTBOUND", idempotencyKey: "press-0004" }, { now: NOW }).catch((e) => e);
    expect(busy).toMatchObject({ code: "CONFLICT", details: { reason: "in_progress" } });
  });

  it("an incomplete card or a city typed by hand is not sent; the panel lists what to finish", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    const { owner, bookingId } = await npOrder();
    await saveWaybillCard(owner, { bookingId, recipientName: "Олена", recipientPhone: "0677654321", city: "Львів", warehouse: "Відділення №12", weightG: 1_000, seats: 1 }, { now: NOW });
    const d = (await getPanelBooking(owner, bookingId)).waybillDraft!;
    expect(d.apiMissing).toEqual(["recipient.cityRef", "recipient.warehouseRef", "recipient.fullName"]);
    const e = await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW }).catch((x) => x);
    expect(e).toMatchObject({ code: "VALIDATION", details: { missing: ["recipient.cityRef", "recipient.warehouseRef", "recipient.fullName"] } });
    expect(np.calls).toHaveLength(0);
    expect((await db().delivery.findUniqueOrThrow({ where: { bookingId } })).waybillLeaseAt).toBeNull();
  });

  it("return TTN: from the customer's branch to ours, the same side pays, the owner is the recipient; the customer gets the number", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    const { owner, customer, bookingId, number } = await npOrder();
    await readyCard(owner, bookingId, { codAmount: 100_000 });
    await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW });
    np.on("Counterparty.save", (p) => [{ Ref: `cp-${String(p.LastName)}`, ContactPerson: { data: [{ Ref: `contact-${String(p.LastName)}` }] } }])
      .on("InternetDocument.save", () => [{ Ref: "doc-ref-back", IntDocNumber: "20450000000002", CostOnSite: 70 }]);

    expect(await createWaybillViaApi(owner, { bookingId, direction: "RETURN", idempotencyKey: "press-back-1" }, { now: NOW }))
      .toMatchObject({ number: "20450000000002", created: true });
    expect(np.called("Counterparty.save").at(-1)!.methodProperties).toMatchObject({ LastName: "Іваненко", FirstName: "Марія", Phone: "380671112233" });
    const props = np.called("InternetDocument.save").at(-1)!.methodProperties;
    expect(props).toMatchObject({
      PayerType: "Sender", // the customer pays on the way there → also on the way back, when handing in
      DateTime: "22.12.2026", InfoRegClientBarcodes: `${number}-R`,
      Sender: "sender-cp-ref", ContactSender: "sender-contact-ref", CitySender: "lviv-city-ref", SenderAddress: "lviv-wh-12-ref", SendersPhone: "380677654321",
      Recipient: "cp-Іваненко", ContactRecipient: "contact-Іваненко", CityRecipient: "sender-city-ref", RecipientAddress: "sender-wh-ref", RecipientsPhone: "380671112233",
    });
    expect(props).not.toHaveProperty("BackwardDeliveryData"); // no cash on delivery on the way back
    expect((await getSettings()).novaPoshta).toMatchObject({ returnRecipientCounterpartyRef: "cp-Іваненко", returnRecipientContactRef: "contact-Іваненко" });
    const note = await db().notification.findFirstOrThrow({ where: { templateKey: "delivery.return_waybill" } });
    expect(note).toMatchObject({ bookingId, payload: { ttnBack: "20450000000002" } });
    expect(note.customerId).toBe(customer.customerId);

    // One return waybill per order.
    await expectDomainError(createWaybillViaApi(owner, { bookingId, direction: "RETURN", idempotencyKey: "press-back-2" }, { now: NOW }), "CONFLICT");
  });

  it("cancels only a waybill made here that Nova Poshta has not received; it stays in the history", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    const { owner, bookingId } = await npOrder();
    await readyCard(owner, bookingId);
    const { waybillId } = await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW });
    await db().novaPoshtaWaybill.update({ where: { id: waybillId }, data: { trackingCode: "5" } });
    expect(await cancelWaybillViaApi(owner, { waybillId }).catch((e) => e)).toMatchObject({ code: "CONFLICT", details: { reason: "handed_in" } });
    await db().novaPoshtaWaybill.update({ where: { id: waybillId }, data: { trackingCode: "1" } });
    expect(await performPanelAction(owner, bookingId, { type: "npCancel", waybillId })).toEqual({});
    expect(np.called("InternetDocument.delete")[0]!.methodProperties).toEqual({ DocumentRefs: "doc-ref-1" });
    expect(await db().novaPoshtaWaybill.findUniqueOrThrow({ where: { id: waybillId } })).toMatchObject({ isActive: false });
    // A new one can be made now; a waybill typed by hand is cancelled in Nova Poshta itself.
    await performPanelAction(owner, bookingId, { type: "waybill", direction: "OUTBOUND", number: "20451111111111" });
    const manual = await db().novaPoshtaWaybill.findFirstOrThrow({ where: { number: "20451111111111" } });
    expect(await cancelWaybillViaApi(owner, { waybillId: manual.id }).catch((e) => e)).toMatchObject({ code: "CONFLICT", details: { reason: "manual" } });
  });

  it("prints through a signed 10-minute link; the key stays on the server", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    process.env.TELEGRAM_ADMIN_BOT_TOKEN = "654321:ADMIN-test-token-xyz";
    const { owner, bookingId } = await npOrder();
    await readyCard(owner, bookingId);
    const { waybillId } = await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW });
    const { link } = await performPanelAction(owner, bookingId, { type: "npPrint", waybillId });
    expect(link).not.toContain(KEY);
    const url = new URL(link!, "http://localhost");
    expect(url.pathname).toBe(`/api/np/print/${waybillId}`);
    const exp = Number(url.searchParams.get("exp"));
    const sig = url.searchParams.get("sig")!;
    const res = await npPrintBySignedLink(waybillId, exp, sig, new Date(exp - 60_000));
    expect(new TextDecoder().decode(res!.pdf)).toBe("%PDF-1.4 ttn");
    expect(np.urls.at(-1)).toBe(`https://my.novaposhta.ua/orders/printDocument/orders[]/20450000000001/type/pdf/apiKey/${KEY}`);
    expect(await npPrintBySignedLink(waybillId, exp, sig.replace(/^./, (c) => (c === "a" ? "b" : "a")))).toBeNull(); // tampered
    expect(await npPrintBySignedLink(waybillId, exp, sig, new Date(exp + 1))).toBeNull(); // expired
    await expectDomainError(npPrintLink(await makeCustomer(), { waybillId }), "FORBIDDEN"); // staff only
  });

  it("tracking keeps the Nova Poshta status and tells the customer once that the parcel is at the branch", async () => {
    process.env.NOVA_POSHTA_API_KEY = KEY;
    const { owner, bookingId } = await npOrder();
    await readyCard(owner, bookingId);
    await createWaybillViaApi(owner, { bookingId, direction: "OUTBOUND", idempotencyKey: "press-0001" }, { now: NOW });
    np.on("TrackingDocument.getStatusDocuments", (p) =>
      (p.Documents as Array<{ DocumentNumber: string }>).map((x) => ({ Number: x.DocumentNumber, StatusCode: "7", Status: "Прибув у відділення" })));
    expect(await trackActiveWaybills({ now: NOW })).toEqual({ checked: 1, arrived: 1 });
    expect(np.called("TrackingDocument.getStatusDocuments")[0]!.methodProperties).toEqual({ Documents: [{ DocumentNumber: "20450000000001", Phone: "380677654321" }] });
    expect(await trackActiveWaybills({ now: new Date(NOW.getTime() + 60_000) })).toEqual({ checked: 0, arrived: 0 }); // asked again in 30 min
    expect(await trackActiveWaybills({ now: new Date(NOW.getTime() + 31 * 60_000) })).toEqual({ checked: 1, arrived: 0 }); // told once
    expect(await db().notification.count({ where: { templateKey: "delivery.arrived", bookingId } })).toBe(1);
    const d = (await getPanelBooking(owner, bookingId)).waybillDraft!;
    expect(d.docs.outbound).toMatchObject({ tracking: { code: "7", status: "Прибув у відділення" }, canCancel: false });

    // Nova Poshta down: the error is reported, and it is asked again in 30 minutes, not every minute.
    const later = new Date(NOW.getTime() + 62 * 60_000);
    np.fail = { timeout: true };
    await expectDomainError(trackActiveWaybills({ now: later }), "NP_ERROR");
    expect(await trackActiveWaybills({ now: new Date(later.getTime() + 60_000) })).toEqual({ checked: 0, arrived: 0 });
  });

  it("the TTN card keeps the list's references; typing the city or branch drops them; a new name drops the recipient", async () => {
    const { owner, bookingId } = await npOrder();
    await readyCard(owner, bookingId);
    await db().delivery.update({ where: { bookingId }, data: { recipientCounterpartyRef: "r", recipientContactRef: "c" } });
    let row = await db().delivery.findUniqueOrThrow({ where: { bookingId } });
    expect(row).toMatchObject({ cityRef: "lviv-city-ref", warehouseRef: "lviv-wh-12-ref" });
    await saveWaybillCard(owner, {
      bookingId, recipientName: "Шевченко Олена Петрівна", recipientPhone: "0677654321", city: "Львів", warehouse: "Відділення №3", weightG: 1_500, seats: 1,
    }, { now: NOW });
    row = await db().delivery.findUniqueOrThrow({ where: { bookingId } });
    expect(row).toMatchObject({ cityRef: "lviv-city-ref", warehouseRef: null, recipientCounterpartyRef: "r" });
    await saveWaybillCard(owner, {
      bookingId, recipientName: "Коваль Олена", recipientPhone: "0677654321", city: "Львів", warehouse: "Відділення №3", codAmount: null,
    }, { now: NOW });
    row = await db().delivery.findUniqueOrThrow({ where: { bookingId } });
    expect(row).toMatchObject({ recipientCounterpartyRef: null, recipientContactRef: null, codAmount: null });
    await expectDomainError(saveWaybillCard(owner, {
      bookingId, recipientName: "Коваль Олена", recipientPhone: "0677654321", city: "Львів", warehouse: "Відділення №3", codAmount: 50,
    }, { now: NOW }), "VALIDATION");
  });

  it("waybill properties: payment control, the owner paying both ways, never a past date", () => {
    const draft = {
      kind: "RENTAL", sendDate: "2026-11-20", payer: "SENDER", returnTrip: { sendBy: "2026-11-25" },
      parcel: { description: "Карнавальні костюми", declaredValue: 350_050, weightG: 2_340, seats: 2 },
    } as unknown as Parameters<typeof internetDocumentProps>[0]["draft"];
    const base = {
      clientNumber: "R-1", draft, today: "2026-12-01",
      np: { ...READY_SENDER, codMethod: "PAYMENT_CONTROL" } as unknown as Parameters<typeof internetDocumentProps>[0]["np"],
      delivery: { cityRef: "c", warehouseRef: "w", recipientPhone: "+380671234567", codAmount: 120_000 },
      recipient: { counterpartyRef: "r", contactRef: "rc", phone: "+380671234567" },
    };
    const out = internetDocumentProps({ ...base, direction: "OUTBOUND" });
    expect(out).toMatchObject({ PayerType: "Sender", DateTime: "01.12.2026", Weight: "2.3", SeatsAmount: "2", Cost: "3501", AfterpaymentOnGoodsCost: "1200" });
    expect(out).not.toHaveProperty("BackwardDeliveryData");
    const back = internetDocumentProps({ ...base, direction: "RETURN" });
    expect(back).toMatchObject({ PayerType: "Recipient", DateTime: "01.12.2026" });
    expect(back).not.toHaveProperty("AfterpaymentOnGoodsCost");
    const noMethod = internetDocumentProps({ ...base, direction: "OUTBOUND", np: { ...base.np, codMethod: null } });
    expect(noMethod).not.toHaveProperty("AfterpaymentOnGoodsCost"); // cash on delivery waits for the owner's choice
  });
});
