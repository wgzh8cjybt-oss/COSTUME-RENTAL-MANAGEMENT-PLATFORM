-- D-060, owner's correction 30.11: «Чим більше — тим вигідніше» is counted per costume, so the table
-- lives on the costume. Additive: existing costumes get an empty table (no discount).
ALTER TABLE "Product" ADD COLUMN     "quantityPrices" JSONB NOT NULL DEFAULT '[]';

-- Keep anything the owner already entered on a category: copy it to that category's costumes.
-- "Category"."quantityPrices" stays in place (not used any more).
UPDATE "Product" p
SET "quantityPrices" = c."quantityPrices"
FROM "Category" c
WHERE p."categoryId" = c."id" AND c."quantityPrices" <> '[]'::jsonb;
