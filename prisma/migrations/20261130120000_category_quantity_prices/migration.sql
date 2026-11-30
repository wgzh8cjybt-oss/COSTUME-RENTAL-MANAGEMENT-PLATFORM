-- D-060: «Чим більше — тим вигідніше» — owner-defined price per day for N costumes of a category.
-- Additive: existing categories get an empty table (no discount).
ALTER TABLE "Category" ADD COLUMN     "quantityPrices" JSONB NOT NULL DEFAULT '[]';
