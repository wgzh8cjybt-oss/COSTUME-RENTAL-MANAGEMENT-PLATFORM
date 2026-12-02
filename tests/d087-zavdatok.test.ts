import { beforeEach, describe, expect, it } from "vitest";
import { renderClientNotification } from "@/bots/client/render";
import { dictionaries } from "@/i18n/dictionaries";
import { EXAMPLE_TERMS, fillExampleTerms, rewordExampleTerms, setPublicText } from "@/server/services/texts";
import { getPublicSettings } from "@/server/services/storefront";
import { book, configure, db, makeCostume, makeCustomer, makeOwner, pickupBooking, resetDb } from "./helpers";

/**
 * Owner 01.12.2026 (D-087): «Завдаток и застава — это по сути у нас одно и то же… Оставь завдаток», «Або застава,
 * або завдаток. У нас что-то одно. Я предлагаю завдаток». One word for the money that guarantees the costume.
 */
const plain = (s: string) => s.replace(/ /g, " ");

describe("one concept: «Завдаток» (D-087)", () => {
  beforeEach(resetDb);

  it("customers read «Завдаток» (ru «Задаток») in the app and in the bot, never «Застава»", async () => {
    expect(dictionaries.uk["common.deposit"]).toBe("Завдаток");
    expect(dictionaries.ru["common.deposit"]).toBe("Задаток");
    expect(dictionaries.uk["terms.deposit"]).toBe("Завдаток");
    for (const dict of Object.values(dictionaries)) {
      for (const text of Object.values(dict)) expect(text).not.toMatch(/застав|залог/i);
    }

    const owner = await makeOwner();
    await configure(owner);
    const costume = await makeCostume(owner);
    const { bookingId } = await book(await makeCustomer(), pickupBooking(costume.variant()));
    const confirmed = await db().notification.findFirstOrThrow({ where: { bookingId, templateKey: "booking.confirmed" } });
    const uk = await renderClientNotification(db(), { templateKey: confirmed.templateKey, payload: confirmed.payload, bookingId, locale: "uk" });
    expect(plain(uk!.text)).toContain("🔒 Завдаток:");
    expect(uk!.text).not.toMatch(/застав/i);
  });

  it("the example terms say «завдаток»: an untouched example is reworded once, the owner's own text stays", async () => {
    const owner = await makeOwner();
    await fillExampleTerms();
    // As the first example was written (D-081), before «завдаток».
    await db().textEntry.update({
      where: { key_locale: { key: "terms.deposit", locale: "uk" } },
      data: { value: EXAMPLE_TERMS["terms.deposit"].replace("• Завдаток — гарантія", "• Застава — гарантія").replace("Його розмір", "Її розмір").replace("повертаємо завдаток.", "повертаємо заставу.").replace("частину завдатку", "частину застави") },
    });
    await setPublicText(owner, { key: "terms.rental", value: "Застава — 50% вартості костюма." }); // the owner's own words

    expect(await rewordExampleTerms()).toEqual({ reworded: ["terms.deposit"], kept: ["terms.rental"] });
    expect(await rewordExampleTerms()).toEqual({ reworded: [], kept: [] }); // once
    const texts = (await getPublicSettings("uk")).texts;
    expect(texts["terms.deposit"]).toBe(EXAMPLE_TERMS["terms.deposit"]);
    expect(texts["terms.rental"]).toBe("Застава — 50% вартості костюма.");
    for (const text of Object.values(EXAMPLE_TERMS)) expect(text).not.toMatch(/застав/i);
  });
});
