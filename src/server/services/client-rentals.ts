import type { Queryable } from "../db/types";

export interface RentalSummary {
  id: string;
  number: string;
  status: string;
  paymentStatus: string;
  depositStatus: string;
  deliveryMethod: string;
  pickupDate: string;
  returnDate: string;
  rentTotalMinor: number;
  depositMinor: number;
}

export interface RentalDetails extends RentalSummary {
  items: { name: string; size: string; quantity: number }[];
}

// A type alias (not an interface) so it satisfies the `Row` index-signature constraint of Queryable.query<T>().
type RentalRow = {
  id: string;
  number: string;
  status: string;
  payment_status: string;
  deposit_status: string;
  delivery_method: string;
  pickup_date: string;
  return_date: string;
  rent_total_minor: number;
  deposit_minor: number;
}

const COLUMNS = `r.id, r.number, r.status::text AS status, r.payment_status::text AS payment_status,
  r.deposit_status::text AS deposit_status, r.delivery_method::text AS delivery_method,
  r.pickup_date::text AS pickup_date, r.return_date::text AS return_date, r.rent_total_minor, r.deposit_minor`;

const toSummary = (row: RentalRow): RentalSummary => ({
  id: row.id,
  number: row.number,
  status: row.status,
  paymentStatus: row.payment_status,
  depositStatus: row.deposit_status,
  deliveryMethod: row.delivery_method,
  pickupDate: row.pickup_date,
  returnDate: row.return_date,
  rentTotalMinor: row.rent_total_minor,
  depositMinor: row.deposit_minor,
});

/** The newest rentals of the customer behind a Telegram account. Ownership is enforced by the join, not by the caller. */
export async function listRentalsForTelegramUser(db: Queryable, telegramId: number | string, limit = 5): Promise<RentalSummary[]> {
  const rows = await db.query<RentalRow>(
    `SELECT ${COLUMNS}
       FROM rentals r
       JOIN customers c ON c.id = r.customer_id
       JOIN users u ON u.id = c.user_id
      WHERE u.telegram_id = $1::bigint
      ORDER BY r.created_at DESC, r.number DESC
      LIMIT $2`,
    [telegramId, limit],
  );
  return rows.map(toSummary);
}

/** One rental, only if it belongs to this Telegram user; otherwise null (a guessed id reveals nothing). */
export async function getRentalForTelegramUser(
  db: Queryable,
  telegramId: number | string,
  rentalId: string,
): Promise<RentalDetails | null> {
  const [row] = await db.query<RentalRow>(
    `SELECT ${COLUMNS}
       FROM rentals r
       JOIN customers c ON c.id = r.customer_id
       JOIN users u ON u.id = c.user_id
      WHERE u.telegram_id = $1::bigint AND r.id = $2::uuid`,
    [telegramId, rentalId],
  );
  if (!row) return null;
  const items = await db.query<{ product_name: string; size_label: string; quantity: number }>(
    `SELECT product_name, size_label, quantity FROM rental_items WHERE rental_id = $1::uuid ORDER BY created_at, id`,
    [rentalId],
  );
  return { ...toSummary(row), items: items.map((i) => ({ name: i.product_name, size: i.size_label, quantity: i.quantity })) };
}
