import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { renderCard } from "@/bots/admin/card";
import { renderClientNotification } from "@/bots/client/render";
import { getAdminBooking } from "@/server/services/admin-queries";
import { checkout } from "@/server/services/booking";
import { updateProduct } from "@/server/services/catalog";
import { configure, db, makeCostume, makeCustomer, makeOwner, NOW, resetDb } from "./helpers";

/**
 * Owner 02.12.2026 (D-090): «При покупке мне не нужно… эти даты». A purchase picked up in person needs no dates:
 * the day and time are agreed with the customer together with the pickup address (D-084).
 */
const plain = (s: string) => s.replace(/ /g, " ");

describe("a purchase without dates (D-090)", () => {
  beforeEach(resetDb);

  it("is ordered without a pickup time; the customer and staff read «agreed», not a made-up date", async () => {
    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner);
    await updateProduct(owner, { productId: costume.product.id, patch: { salePrice: 150_000 } });
    const customer = await makeCustomer();

    const res = await checkout(customer, {
      idempotencyKey: randomUUID(), deliveryMethod: "PICKUP", purchaseItems: [{ variantId: costume.variant(), quantity: 1 }],
      contactName: "Олена Шевченко", contactPhone: "0671234567",
    }, { now: NOW });
    const bookingId = res.orders[0]!.bookingId;
    expect(await db().booking.findUniqueOrThrow({ where: { id: bookingId } })).toMatchObject({ kind: "SALE", status: "RESERVED", pickupAt: null });

    const confirmed = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "sale.confirmed" } });
    const msg = await renderClientNotification(db(), { templateKey: confirmed.templateKey, payload: confirmed.payload, bookingId, locale: "uk" });
    expect(plain(msg!.text)).toContain("🗓 Отримання: день і час узгодимо з вами");
    expect(plain(renderCard((await getAdminBooking(owner, bookingId))!))).toContain("Отримання: час не обрано — узгодьте з клієнтом");
  });
});
