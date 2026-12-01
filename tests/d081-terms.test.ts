import { beforeEach, describe, expect, it } from "vitest";
import { getPublicSettings } from "@/server/services/storefront";
import { EXAMPLE_TERMS, fillExampleTerms, setPublicText } from "@/server/services/texts";
import { db, expectDomainError, makeOwner, makeStaff, resetDb } from "./helpers";

/** Owner 01.12.2026 (D-081): «пропиши условия, хотя бы пример условий» — example terms once, editable in the panel. */
describe("rental terms (D-081)", () => {
  beforeEach(resetDb);

  it("fills the example terms once, only where nothing is written; customers see them", async () => {
    const owner = await makeOwner();
    await setPublicText(owner, { key: "terms.deposit", value: "Застава — 50% вартості костюма." });
    expect(await fillExampleTerms()).toEqual({ filled: ["terms.rental", "terms.return", "terms.delivery"] });
    expect(await fillExampleTerms()).toEqual({ filled: [] }); // once

    const texts = (await getPublicSettings("uk")).texts;
    expect(texts["terms.deposit"]).toBe("Застава — 50% вартості костюма."); // the owner's text stays
    expect(texts["terms.rental"]).toBe(EXAMPLE_TERMS["terms.rental"]);
    expect((await getPublicSettings("ru")).texts["terms.return"]).toBe(EXAMPLE_TERMS["terms.return"]); // same text for everyone

    // No amounts, deadlines or penalties nobody set.
    for (const text of Object.values(EXAMPLE_TERMS)) expect(text).not.toMatch(/\d/);
  });

  it("only the owner edits, only these four texts", async () => {
    const owner = await makeOwner();
    await setPublicText(owner, { key: "terms.rental", value: "Нові умови" });
    expect(await db().textEntry.findUniqueOrThrow({ where: { key_locale: { key: "terms.rental", locale: "uk" } } })).toMatchObject({ value: "Нові умови" });
    await expectDomainError(setPublicText(owner, { key: "bot.welcome", value: "x" }), "VALIDATION");
    await expectDomainError(setPublicText(await makeStaff(), { key: "terms.rental", value: "x" }), "FORBIDDEN");
    await expectDomainError(setPublicText(owner, { key: "terms.rental", value: "  " }), "VALIDATION");
  });
});
