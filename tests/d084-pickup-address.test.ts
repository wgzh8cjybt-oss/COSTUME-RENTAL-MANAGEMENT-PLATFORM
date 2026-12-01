import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderCard } from "@/bots/admin/card";
import { renderClientNotification } from "@/bots/client/render";
import { SYSTEM_ACTOR } from "@/server/auth/actor";
import { setStorageOverride, type ObjectStorage } from "@/server/integrations/storage";
import { getAdminBooking } from "@/server/services/admin-queries";
import { getPanelBooking, performPanelAction } from "@/server/services/admin-panel";
import { getSettings, requireBookingRules, updateSettings } from "@/server/services/settings";
import { applyOwnerSetup20261201, importStarterCatalog } from "@/server/services/starter-catalog";
import { book, configure, db, makeCostume, makeCustomer, makeOwner, NOW, pickupBooking, resetDb } from "./helpers";

/**
 * Owner 01.12.2026 (D-084): «у клиентов пишется: очікуйте, вам прийде адреса… с админ панели пишется адрес, и он
 * появляется как в приложении, так и приходит в Telegram-боте». Plus the owner's pickup hours, cleaning time,
 * Nova Poshta days and one unit to try an order.
 */

const plain = (s: string) => s.replace(/ /g, " ");

describe("pickup address sent per order (D-084)", () => {
  beforeEach(resetDb);

  it("without an address the order is taken; the customer is told it will come; staff send it, the bot and the app show it", async () => {
    const owner = await makeOwner();
    await configure(owner);
    await updateSettings(owner, { pickup: { address: null } });
    const costume = await makeCostume(owner);
    const customer = await makeCustomer();
    const { bookingId } = await book(customer, pickupBooking(costume.variant()));
    expect((await db().delivery.findUniqueOrThrow({ where: { bookingId } })).pickupAddress).toBeNull();

    const confirmed = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "booking.confirmed" } });
    const msg = await renderClientNotification(db(), { templateKey: confirmed.templateKey, payload: confirmed.payload, bookingId, locale: "uk" });
    expect(plain(msg!.text)).toContain("📦 Самовивіз\n📍 Адресу видачі надішлемо окремим повідомленням.");

    // Staff see that the customer waits, and send the address.
    let panel = await getPanelBooking(owner, bookingId);
    expect(panel.actions.pickupAddressMissing).toBe(true);
    expect(plain(renderCard((await getAdminBooking(owner, bookingId))!))).toContain("адресу ще не надіслано");
    await performPanelAction(owner, bookingId, { type: "pickupAddress", address: "Київ, вул. Січових Стрільців, 5, під’їзд 2" });
    panel = await getPanelBooking(owner, bookingId);
    expect(panel.actions.pickupAddressMissing).toBe(false);

    const sent = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "pickup.address" } });
    const text = plain((await renderClientNotification(db(), { templateKey: sent.templateKey, payload: sent.payload, bookingId, locale: "uk" }))!.text);
    expect(text).toContain("📍 Адреса видачі для бронювання");
    expect(text).toContain("Київ, вул. Січових Стрільців, 5, під’їзд 2");
    // A second address is a change, not the first one.
    await performPanelAction(owner, bookingId, { type: "pickupAddress", address: "Київ, вул. Хрещатик, 10" });
    expect(await db().notification.count({ where: { bookingId, templateKey: "pickup.details_changed" } })).toBe(1);
  });

  it("the owner's setup is applied once: pickup hours, cleaning time, Nova Poshta days, one unit of «Дід Мороз (червоний)»", async () => {
    const owner = await makeOwner();
    expect(await applyOwnerSetup20261201()).toEqual({ ran: false }); // the costume is not there yet
    setStorageOverride(new (class implements ObjectStorage { async put() {} })());
    await importStarterCatalog(SYSTEM_ACTOR, { skus: ["ADL-DIDMOROZ-01"] }, { now: NOW });
    setStorageOverride(undefined);
    await updateSettings(owner, { rental: { dayMode: "HOURS_24" } });

    expect(await applyOwnerSetup20261201()).toEqual({ ran: true, unit: "DIDMOROZ-001" });
    expect(await applyOwnerSetup20261201()).toEqual({ ran: false });
    const s = await getSettings();
    expect(s.pickup).toMatchObject({ enabled: true, address: null, weekdays: [1, 2, 3, 4, 5, 6], openTime: "10:00", closeTime: "19:00", slotMinutes: 60 });
    expect(s.buffers.afterHours).toBe(12);
    expect(s.novaPoshta).toMatchObject({ enabled: true, outboundTransitDays: 1, returnTransitDays: 1 });
    expect(() => requireBookingRules(s, "PICKUP")).not.toThrow(); // no address needed
    expect(() => requireBookingRules(s, "NOVA_POSHTA")).not.toThrow();
    const unit = await db().costumeUnit.findFirstOrThrow({ where: { product: { sku: "ADL-DIDMOROZ-01" } } });
    expect(unit).toMatchObject({ inventoryNumber: "DIDMOROZ-001", state: "AVAILABLE" });
  });
});

afterEach(() => setStorageOverride(undefined));
