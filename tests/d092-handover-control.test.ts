import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cardButtons } from "@/bots/admin/card";
import { processAdminUpdate } from "@/bots/admin/handler";
import { renderAdminNotification } from "@/bots/admin/render";
import type { TelegramUpdate } from "@/server/integrations/telegram/bot-api";
import { getAdminBooking } from "@/server/services/admin-queries";
import { getPanelBooking, performPanelAction } from "@/server/services/admin-panel";
import { transitionBooking } from "@/server/services/booking";
import { addWaybill } from "@/server/services/delivery";
import {
  confirmHandover, listHandoverProblems, normalizeUnitNumber, reviewHandoverProblem,
} from "@/server/services/handover-control";
import { book, configure, db, expectDomainError, makeCostume, makeCustomer, makeOwner, makeStaff, npBooking, pickupBooking, resetDb } from "./helpers";
import { fakeTelegram } from "./fake-telegram";

/**
 * Owner 02.12.2026 (D-092): «у работника должно быть подтверждение, что он отдал, или подтверждение, что он отправил
 * новой почтой… контроль, тот ли костюм по той ли ТТНке он отправил, тому ли получателю… все ошибки должен видеть
 * владелец в чате своем и в своем боте, в мини-ап, на своей панели».
 */
async function readyOrder(method: "PICKUP" | "NOVA_POSHTA") {
  const owner = await makeOwner();
  await configure(owner);
  const costume = await makeCostume(owner, { units: 2 });
  const { bookingId } = await book(await makeCustomer(), method === "PICKUP" ? pickupBooking(costume.variant()) : npBooking(costume.variant()));
  await transitionBooking(owner, { bookingId, to: "PREPARING" });
  await transitionBooking(owner, { bookingId, to: "READY_TO_SHIP" });
  const units = await db().bookingItemUnit.findMany({ where: { bookingItem: { bookingId }, isActive: true }, include: { unit: true } });
  const other = await db().costumeUnit.findFirstOrThrow({ where: { productId: costume.product.id, id: { notIn: units.map((u) => u.unitId) } } });
  return { owner, bookingId, number: units[0]!.unit.inventoryNumber, otherNumber: other.inventoryNumber };
}

describe("hand-over control (D-092)", () => {
  beforeEach(resetDb);

  it("typed tag numbers forgive case, spaces, dashes and Cyrillic look-alikes", () => {
    expect(normalizeUnitNumber(" моusе 01–001 ")).toBe("MOUSE01-001");
    expect(normalizeUnitNumber("mouse-01-001")).toBe("MOUSE-01-001");
    expect(normalizeUnitNumber("САНТА-001")).toBe("CAHTA-001"); // only look-alike letters change
  });

  it("pickup: no plain «Видано»; a wrong costume stops it and the owner sees it; the right one hands it over and is the confirmation", async () => {
    const { owner, bookingId, number, otherNumber } = await readyOrder("PICKUP");
    const worker = await makeStaff();
    await db().staffUser.update({ where: { id: worker.type === "STAFF" ? worker.staffId : "" }, data: { name: "Коваль Максим" } });

    const panel = await getPanelBooking(worker, bookingId);
    expect(panel.actions.transitions).not.toContain("RENTAL_ACTIVE");
    expect(panel.actions.handover).toMatchObject({ kind: "HANDOVER", target: "RENTAL_ACTIVE", pieces: [{ inventoryNumber: number }], customer: expect.any(String) });
    await expectDomainError(performPanelAction(worker, bookingId, { type: "status", to: "RENTAL_ACTIVE" }), "CONTROL_REQUIRED");

    // The wrong costume: nothing is handed over, the check is kept, the owner (only) is told.
    const order = await db().booking.findUniqueOrThrow({ where: { id: bookingId } });
    await expectDomainError(performPanelAction(worker, bookingId, { type: "handover", unitNumbers: [otherNumber], customerCheck: order.number }), "CONTROL_MISMATCH");
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("READY_TO_SHIP");
    const alert = await db().notification.findFirstOrThrow({ where: { templateKey: "admin.control_failed" }, include: { staffUser: true } });
    expect(alert.staffUser!.role).toBe("OWNER");
    expect(await db().notification.count({ where: { templateKey: "admin.control_failed" } })).toBe(1); // not to the worker
    const text = (await renderAdminNotification(db(), alert))!.text;
    expect(text).toContain("Перевірка видачі не пройшла");
    expect(text).toContain("Коваль Максим");
    expect(text).toContain(`${otherNumber} — не з цього замовлення`);
    expect(text).toContain(`штуку ${number} не перевірено`);

    // The owner's list in the panel; staff do not see it; «Переглянуто» keeps the record.
    const problems = await listHandoverProblems(owner);
    expect(problems).toMatchObject([{ number: (await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).number, staff: "Коваль Максим", reviewedAt: null }]);
    await expectDomainError(listHandoverProblems(worker), "FORBIDDEN");
    expect(await reviewHandoverProblem(owner, { checkId: problems[0]!.id })).toEqual({ reviewed: true });
    expect(await reviewHandoverProblem(owner, { checkId: problems[0]!.id })).toEqual({ reviewed: false });
    await expect(db().handoverCheck.delete({ where: { id: problems[0]!.id } })).rejects.toThrow(); // history stays

    // The right costume but another customer's order number: stopped too.
    const wrongCustomer = await confirmHandover(worker, { bookingId, unitNumbers: [number], customerCheck: "R-2026-999999" }).catch((e: unknown) => e);
    expect((wrongCustomer as { details: { problems: Array<{ code: string }> } }).details.problems.map((p) => p.code)).toEqual(["CUSTOMER_WRONG"]);
    await reviewHandoverProblem(owner, { checkId: (wrongCustomer as { details: { checkId: string } }).details.checkId });

    // The right costume typed in lower case, the customer says the short number: handed over; the check is the confirmation.
    const tail = String(Number(order.number.split("-").at(-1)));
    await performPanelAction(worker, bookingId, { type: "handover", unitNumbers: [number.toLowerCase()], customerCheck: tail });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("RENTAL_ACTIVE");
    const after = await getPanelBooking(owner, bookingId);
    expect(after.checks.map((c) => ({ ok: c.ok, staff: c.staff }))).toEqual([
      { ok: true, staff: "Коваль Максим" }, { ok: false, staff: "Коваль Максим" }, { ok: false, staff: "Коваль Максим" },
    ]);
    expect(after.actions.handover).toBeNull();
    // A second tap changes nothing.
    expect(await confirmHandover(worker, { bookingId, unitNumbers: [number] })).toMatchObject({ alreadyDone: true });
    expect(await db().handoverCheck.count()).toBe(3);
  });

  it("Nova Poshta: the TTN on the parcel and the recipient's phone must be this order's", async () => {
    const { owner, bookingId, number } = await readyOrder("NOVA_POSHTA");
    await expectDomainError(confirmHandover(owner, { bookingId, unitNumbers: [number], waybillNumber: "20450000000001", phoneLast4: "4567" }), "WAYBILL_REQUIRED");
    await addWaybill(owner, { bookingId, direction: "OUTBOUND", number: "20450000000001" });
    const booking = await db().booking.findUniqueOrThrow({ where: { id: bookingId }, include: { delivery: true } });
    const last4 = (booking.delivery?.recipientPhone ?? booking.contactPhone).replace(/\D/g, "").slice(-4);

    const wrong = await confirmHandover(owner, { bookingId, unitNumbers: [number], waybillNumber: "2045 0000 0000 99", phoneLast4: "0000" }).catch((e: unknown) => e);
    expect(wrong).toMatchObject({ code: "CONTROL_MISMATCH" });
    const codes = ((wrong as { details: { problems: Array<{ code: string }> } }).details.problems).map((p) => p.code);
    expect(codes).toEqual(["WAYBILL_WRONG", "PHONE_WRONG"]);
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("READY_TO_SHIP");

    await confirmHandover(owner, { bookingId, unitNumbers: [number], waybillNumber: "2045 0000 0000 01", phoneLast4: last4 });
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("SHIPPED_TO_CUSTOMER");
    expect(await db().handoverCheck.findFirstOrThrow({ where: { ok: true } })).toMatchObject({ kind: "SHIPMENT" });
  });
});

describe("admin bot: «Видано» / «Відправлено» only with the check (D-092)", () => {
  const saved = { owner: process.env.OWNER_TELEGRAM_ID, base: process.env.APP_BASE_URL };
  afterEach(() => {
    for (const [k, v] of [["OWNER_TELEGRAM_ID", saved.owner], ["APP_BASE_URL", saved.base]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  beforeEach(resetDb);

  it("the card offers the check in the panel; an old status button is refused", async () => {
    process.env.APP_BASE_URL = "https://example.test";
    const { owner, bookingId } = await readyOrder("PICKUP");
    const buttons = cardButtons((await getAdminBooking(owner, bookingId))!, owner).inline_keyboard.flat();
    expect(buttons.some((b) => "callback_data" in b && String(b.callback_data).startsWith("st:") && String(b.callback_data).includes(bookingId) && b.text.includes("Видано"))).toBe(false);
    expect(buttons.find((b) => b.text === "🔒 Видати з перевіркою")).toMatchObject({ web_app: { url: `https://example.test/admin/orders/${bookingId}` } });

    const ownerRow = await db().staffUser.findFirstOrThrow({ where: { role: "OWNER" } });
    process.env.OWNER_TELEGRAM_ID = String(ownerRow.telegramId);
    const tg = fakeTelegram();
    const id = Number(ownerRow.telegramId);
    const update: TelegramUpdate = {
      update_id: 1,
      callback_query: { id: "cb1", from: { id, first_name: "O" }, data: `st:act:${bookingId}`, message: { message_id: 5, chat: { id, type: "private" } } },
    };
    const { STATUS_CODES } = await import("@/bots/admin/card");
    const code = Object.entries(STATUS_CODES).find(([, s]) => s === "RENTAL_ACTIVE")![0];
    update.callback_query!.data = `st:${code}:${bookingId}`;
    await processAdminUpdate(update, { api: tg.api, storage: null });
    expect(tg.lastText()).toContain("з перевіркою");
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).status).toBe("READY_TO_SHIP");
  });
});
