-- The owner's costumes are added to the catalog as drafts with photos first; the owner sets the prices
-- later in the panel (D-071, owner 30.11 and 01.12.2026). A draft may have no day price or deposit yet.
ALTER TABLE "Product" ALTER COLUMN "dayPrice" DROP NOT NULL;
ALTER TABLE "Product" ALTER COLUMN "deposit" DROP NOT NULL;

-- Hand-written (Prisma does not see it): customers only ever see a costume with a price and a deposit.
-- "Product_prices" (≥ 0) still applies whenever a price is set.
ALTER TABLE "Product" ADD CONSTRAINT "Product_priced_when_published" CHECK (
  "status" <> 'PUBLISHED' OR ("dayPrice" IS NOT NULL AND "deposit" IS NOT NULL)
);
