import { beforeEach, describe, expect, it } from "vitest";
import { renderAdminNotification } from "@/bots/admin/render";
import { renderClientNotification } from "@/bots/client/render";
import { getPanelBooking, performPanelAction } from "@/server/services/admin-panel";
import { transitionBooking } from "@/server/services/booking";
import { recordDepositReceived, recordPayment } from "@/server/services/ledger";
import { inspectUnit } from "@/server/services/returns";
import { EARLIER_EXAMPLE_TERMS, EXAMPLE_TERMS, rewordExampleTerms } from "@/server/services/texts";
import { book, configure, db, makeCostume, makeCustomer, makeOwner, makeStaff, NOW, pickupBooking, resetDb } from "./helpers";

/**
 * Owner 02.12.2026 (D-096): «человек оплачивает залог и аренду сразу, а потом ему возвращается залог после проверки
 * костюма. Если с костюмом все хорошо, то мы возвращаем ему залог… если с костюмом что-то повреждено, естественно,
 * залог не возвращается».
 */
const T = (iso: string) => new Date(iso);
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");

async function returnedOrder() {
  const owner = await makeOwner();
  await configure(owner);
  const costume = await makeCostume(owner, { deposit: 150_000, dayPrice: 80_000 });
  const { bookingId } = await book(await makeCustomer(), pickupBooking(costume.variant()));
  // Rent and deposit paid together, at once.
  await recordPayment(owner, { bookingId, amount: 160_000, method: "CASH" });
  await recordDepositReceived(owner, { bookingId, amount: 150_000, method: "CASH" });
  for (const to of ["PREPARING", "READY_TO_SHIP", "RENTAL_ACTIVE"] as const) await transitionBooking(owner, { bookingId, to, at: T("2026-12-10T08:00:00Z") }, { now: NOW });
  await transitionBooking(owner, { bookingId, to: "RETURNED", at: T("2026-12-12T08:00:00Z") }, { now: NOW });
  return { owner, bookingId, unitId: costume.units.ONE![0]! };
}

async function clientText(bookingId: string, templateKey: string) {
  const n = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey } });
  return plain((await renderClientNotification(db(), { templateKey: n.templateKey, payload: n.payload, bookingId, locale: "uk" }))!.text);
}
async function ownerText(bookingId: string) {
  const n = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "admin.deposit_decision" }, include: { staffUser: true } });
  expect(n.staffUser!.role).toBe("OWNER");
  return plain((await renderAdminNotification(db(), n))!.text);
}

describe("the deposit after the return check (D-096)", () => {
  beforeEach(resetDb);

  it("the customer is told the deposit comes back after the check", async () => {
    const { bookingId } = await returnedOrder();
    expect(await clientText(bookingId, "booking.confirmed")).toContain("🔒 Завдаток: 1 500 ₴ — повернемо після перевірки костюма");
  });

  it("all fine → the owner is told to return it; one tap returns it; the customer is told", async () => {
    const { owner, bookingId, unitId } = await returnedOrder();
    await inspectUnit(owner, { bookingId, unitId, completenessOk: true, isDirty: true, isDamaged: false, outcome: "CLEANING" }, { now: T("2026-12-12T09:00:00Z") });
    expect(await ownerText(bookingId)).toContain("костюм перевірено — все гаразд.\nПоверніть клієнту завдаток 1 500 ₴");
    expect(await db().notification.count({ where: { templateKey: "admin.deposit_decision" } })).toBe(1); // owners only

    const panel = await getPanelBooking(owner, bookingId);
    expect(panel.actions.depositDecision).toEqual({ held: 150_000, damaged: false, reasons: [] });
    expect((await getPanelBooking(await makeStaff(), bookingId)).actions.depositDecision).toBeNull(); // money — owner / finance
    await performPanelAction(owner, bookingId, { type: "depositRefund", amount: 150_000, method: "CASH", idempotencyKey: "refund-after-check-1" });
    expect(await clientText(bookingId, "deposit.refunded")).toContain("💸 Повернули завдаток 1 500 ₴");
    expect((await getPanelBooking(owner, bookingId)).actions.depositDecision).toBeNull();
  });

  it("damage → the owner is told to keep it, with what was found; the customer gets the amount and the reason", async () => {
    const { owner, bookingId, unitId } = await returnedOrder();
    await inspectUnit(owner, {
      bookingId, unitId, completenessOk: true, isDirty: false, isDamaged: true, damageDescription: "порвано рукав", outcome: "REPAIR",
    }, { now: T("2026-12-12T09:00:00Z") });
    const text = await ownerText(bookingId);
    expect(text).toContain("костюм перевірено — є пошкодження:");
    expect(text).toContain("пошкодження — порвано рукав");
    expect(text).toContain("Завдаток 1 500 ₴ не повертається");

    const decision = (await getPanelBooking(owner, bookingId)).actions.depositDecision!;
    expect(decision).toMatchObject({ held: 150_000, damaged: true });
    await performPanelAction(owner, bookingId, { type: "depositWithhold", amount: decision.held, reason: decision.reasons.join("; "), idempotencyKey: "keep-after-check-1" });
    const msg = await clientText(bookingId, "deposit.withheld");
    expect(msg).toContain("після перевірки костюма утримано 1 500 ₴");
    expect(msg).toContain("Причина:");
    expect(msg).toContain("порвано рукав");
    expect((await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).depositStatus).toBe("WITHHELD");
  });

  it("the example terms say it; any untouched earlier example is reworded once, the owner's own text stays", async () => {
    expect(EXAMPLE_TERMS["terms.deposit"]).toContain("Завдаток сплачуєте разом з орендою");
    expect(EXAMPLE_TERMS["terms.deposit"]).toContain("Якщо все гаразд — повертаємо завдаток повністю");
    expect(EXAMPLE_TERMS["terms.deposit"]).toContain("завдаток не повертається");
    expect(EXAMPLE_TERMS["terms.rental"]).toContain("Оренду й завдаток сплачуєте разом, одразу");
    const [v1, v2] = EARLIER_EXAMPLE_TERMS;
    await db().textEntry.createMany({
      data: [
        { key: "terms.rental", locale: "uk", value: v1!["terms.rental"] }, // first example (застава)
        { key: "terms.deposit", locale: "uk", value: v2!["terms.deposit"] }, // the D-087 wording
        { key: "terms.return", locale: "uk", value: "Свої умови повернення, застава 10%" }, // the owner's own
        { key: "terms.delivery", locale: "uk", value: EXAMPLE_TERMS["terms.delivery"] },
      ],
    });
    expect(await rewordExampleTerms()).toEqual({ reworded: ["terms.deposit", "terms.rental"].sort() as never, kept: ["terms.return"] });
    expect(await rewordExampleTerms()).toEqual({ reworded: [], kept: [] });
    const rows = Object.fromEntries((await db().textEntry.findMany()).map((r) => [r.key, r.value]));
    expect(rows["terms.rental"]).toBe(EXAMPLE_TERMS["terms.rental"]);
    expect(rows["terms.deposit"]).toBe(EXAMPLE_TERMS["terms.deposit"]);
    expect(rows["terms.return"]).toBe("Свої умови повернення, застава 10%");
  });
});
