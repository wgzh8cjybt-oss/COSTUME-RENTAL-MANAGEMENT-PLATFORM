import type { Db } from "../../src/server/db/types";

let sequence = 0;

export async function createCustomer(
  db: Db,
  options: { telegramId?: number; fullName?: string; phone?: string } = {},
): Promise<{ userId: string; customerId: string; telegramId: number }> {
  const telegramId = options.telegramId ?? 7_000_000_000 + ++sequence;
  const [user] = await db.query<{ id: string }>(
    "INSERT INTO users (telegram_id, first_name) VALUES ($1::bigint, 'Test') RETURNING id",
    [telegramId],
  );
  const [customer] = await db.query<{ id: string }>(
    "INSERT INTO customers (user_id, full_name, phone) VALUES ($1, $2, $3) RETURNING id",
    [user!.id, options.fullName ?? "Олена Тестова", options.phone ?? "+380501234567"],
  );
  return { userId: user!.id, customerId: customer!.id, telegramId };
}

export async function createProductWithVariant(
  db: Db,
  options: { sku?: string; name?: string; size?: string; dailyPriceMinor?: number } = {},
): Promise<{ productId: string; variantId: string }> {
  const n = ++sequence;
  const [product] = await db.query<{ id: string }>(
    "INSERT INTO products (sku, name, daily_price_minor) VALUES ($1, $2, $3) RETURNING id",
    [options.sku ?? `SKU-${n}`, options.name ?? `Costume ${n}`, options.dailyPriceMinor ?? 80000],
  );
  const [variant] = await db.query<{ id: string }>(
    "INSERT INTO product_variants (product_id, size_label) VALUES ($1, $2) RETURNING id",
    [product!.id, options.size ?? "ONE SIZE"],
  );
  return { productId: product!.id, variantId: variant!.id };
}

export interface RentalFixture {
  customerId: string;
  number?: string;
  status?: string;
  paymentStatus?: string;
  depositStatus?: string;
  deliveryMethod?: "PICKUP" | "NOVA_POSHTA";
  pickupDate?: string;
  returnDate?: string;
  rentTotalMinor?: number;
  depositMinor?: number;
  createdAt?: string;
  items?: { name: string; size?: string; quantity?: number }[];
}

/** Inserts a rental row directly (the booking service builds them in production). Totals are kept consistent. */
export async function createRental(db: Db, options: RentalFixture): Promise<{ id: string; number: string }> {
  const number = options.number ?? `R-2026-${String(++sequence).padStart(6, "0")}`;
  const pickup = options.pickupDate ?? "2026-12-20";
  const ret = options.returnDate ?? "2026-12-22";
  const total = options.rentTotalMinor ?? 160000;
  const [rental] = await db.query<{ id: string }>(
    `INSERT INTO rentals (number, customer_id, source, status, payment_status, deposit_status, delivery_method,
        customer_name, customer_phone, pickup_date, return_date, rental_start_at, rental_end_at, billable_days,
        rent_gross_minor, rent_total_minor, deposit_minor, created_at)
     VALUES ($1, $2, 'MINI_APP', $3::rental_status, $4::payment_status, $5::deposit_status, $6::delivery_method,
        'Test', '+380501234567', $7::date, $8::date, ($7::date)::timestamptz, (($8::date) + 1)::timestamptz, 3,
        $9, $9, $10, COALESCE($11::timestamptz, now()))
     RETURNING id`,
    [
      number,
      options.customerId,
      options.status ?? "RESERVED",
      options.paymentStatus ?? "UNPAID",
      options.depositStatus ?? "NOT_PAID",
      options.deliveryMethod ?? "PICKUP",
      pickup,
      ret,
      total,
      options.depositMinor ?? 200000,
      options.createdAt ?? null,
    ],
  );
  for (const item of options.items ?? [{ name: "Надувний динозавр" }]) {
    const { productId, variantId } = await createProductWithVariant(db, { name: item.name, size: item.size });
    await db.query(
      `INSERT INTO rental_items (rental_id, product_id, variant_id, quantity, product_name, product_sku, size_label,
          daily_price_minor, deposit_per_unit_minor, line_gross_minor, line_deposit_minor)
       VALUES ($1, $2, $3, $4, $5, 'SKU', $6, 80000, 100000, 80000, 100000)`,
      [rental!.id, productId, variantId, item.quantity ?? 1, item.name, item.size ?? "ONE SIZE"],
    );
  }
  return { id: rental!.id, number };
}
