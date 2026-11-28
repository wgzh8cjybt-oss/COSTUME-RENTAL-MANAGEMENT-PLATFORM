-- Part 2/3: people, settings, rentals, unit occupancy (the double-booking guard), history, outbox, delivery.

CREATE TYPE rental_status AS ENUM (
  'NEW_REQUEST', 'RESERVED', 'AWAITING_PAYMENT', 'PREPARING', 'READY_TO_SHIP', 'SHIPPED_TO_CUSTOMER',
  'DELIVERED_TO_CUSTOMER', 'RENTAL_ACTIVE', 'RETURN_EXPECTED', 'RETURN_SHIPPED', 'RETURNED',
  'INSPECTION', 'COMPLETED', 'OVERDUE', 'CANCELLED'
);
-- Booking, payment and deposit statuses are independent of each other.
CREATE TYPE payment_status AS ENUM ('UNPAID', 'PARTIALLY_PAID', 'PAID', 'REFUNDED');
CREATE TYPE deposit_status AS ENUM ('NOT_PAID', 'PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'WITHHELD');
CREATE TYPE delivery_method AS ENUM ('NOVA_POSHTA', 'PICKUP');
CREATE TYPE rental_source AS ENUM ('MINI_APP', 'ADMIN_WEB', 'ADMIN_BOT');
CREATE TYPE actor_type AS ENUM ('SYSTEM', 'CUSTOMER', 'ADMIN');
CREATE TYPE admin_role AS ENUM ('OWNER', 'MANAGER');
CREATE TYPE occupancy_kind AS ENUM ('RENTAL', 'MANUAL_BLOCK', 'INSPECTION', 'CLEANING', 'REPAIR');
CREATE TYPE history_entity AS ENUM ('RENTAL', 'UNIT', 'PAYMENT', 'DEPOSIT');
CREATE TYPE notification_channel AS ENUM ('TELEGRAM_CLIENT', 'TELEGRAM_ADMIN');
CREATE TYPE notification_status AS ENUM ('PENDING', 'SENT', 'FAILED', 'SKIPPED');

CREATE FUNCTION forbid_modification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END $$;

-- Telegram identity. A user exists as soon as someone opens the bot, before any booking.
CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  telegram_id      bigint UNIQUE,
  telegram_username text,
  first_name       text,
  last_name        text,
  language_code    text,
  bot_blocked_at   timestamptz,
  last_seen_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- Business customer record, created with the first booking (name and phone are required then).
CREATE TABLE customers (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                  uuid UNIQUE REFERENCES users (id),
  full_name                text NOT NULL,
  phone                    text NOT NULL,
  email                    text,
  admin_notes              text,
  personal_data_consent_at timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customers_phone_format CHECK (phone ~ '^\+[0-9]{10,15}$')
);
CREATE INDEX customers_phone_idx ON customers (phone);

CREATE TABLE admins (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL UNIQUE REFERENCES users (id),
  role       admin_role NOT NULL DEFAULT 'MANAGER',
  is_active  boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Admin-editable business rules and texts (pricing, buffers, prepayment, message templates...).
CREATE TABLE business_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES admins (id)
);

-- R-2026-000001: one counter row per year. The increment happens inside the booking transaction,
-- so a rolled-back booking does not burn a number and two bookings can never get the same one.
CREATE TABLE rental_number_counters (
  year       integer PRIMARY KEY,
  last_value integer NOT NULL DEFAULT 0 CHECK (last_value >= 0)
);

CREATE FUNCTION next_rental_number(p_year integer) RETURNS text LANGUAGE sql AS $$
  INSERT INTO rental_number_counters (year, last_value) VALUES (p_year, 1)
  ON CONFLICT (year) DO UPDATE SET last_value = rental_number_counters.last_value + 1
  RETURNING 'R-' || p_year::text || '-' || lpad(last_value::text, 6, '0');
$$;

CREATE TABLE rentals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number           text NOT NULL UNIQUE,
  customer_id      uuid NOT NULL REFERENCES customers (id),
  source           rental_source NOT NULL,
  status           rental_status NOT NULL DEFAULT 'RESERVED',
  payment_status   payment_status NOT NULL DEFAULT 'UNPAID',
  deposit_status   deposit_status NOT NULL DEFAULT 'NOT_PAID',
  delivery_method  delivery_method NOT NULL,
  -- Contact snapshot at booking time (the customer record may change later).
  customer_name    text NOT NULL,
  customer_phone   text NOT NULL,
  customer_comment text,
  -- Rental period: Kyiv calendar dates plus the exact instants they map to.
  pickup_date      date NOT NULL,
  return_date      date NOT NULL,
  rental_start_at  timestamptz NOT NULL,
  rental_end_at    timestamptz NOT NULL,
  billable_days    integer NOT NULL CHECK (billable_days >= 1),
  -- Money in minor units. The deposit is NOT part of rent_total_minor and is never revenue.
  currency         char(3) NOT NULL DEFAULT 'UAH',
  rent_gross_minor integer NOT NULL CHECK (rent_gross_minor >= 0),
  discount_minor   integer NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  fees_minor       integer NOT NULL DEFAULT 0 CHECK (fees_minor >= 0),
  delivery_fee_minor integer CHECK (delivery_fee_minor IS NULL OR delivery_fee_minor >= 0),
  rent_total_minor integer NOT NULL CHECK (rent_total_minor >= 0),
  deposit_minor    integer NOT NULL DEFAULT 0 CHECK (deposit_minor >= 0),
  pricing_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  hold_expires_at  timestamptz,
  idempotency_key  text,
  request_hash     text,
  cancelled_at     timestamptz,
  cancel_reason    text,
  version          integer NOT NULL DEFAULT 1,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rentals_number_format CHECK (number ~ '^R-[0-9]{4}-[0-9]{6}$'),
  CONSTRAINT rentals_dates_order CHECK (return_date >= pickup_date),
  CONSTRAINT rentals_instants_order CHECK (rental_end_at > rental_start_at),
  CONSTRAINT rentals_discount_le_gross CHECK (discount_minor <= rent_gross_minor),
  CONSTRAINT rentals_total_consistent CHECK (
    rent_total_minor = rent_gross_minor - discount_minor + fees_minor + COALESCE(delivery_fee_minor, 0)
  ),
  CONSTRAINT rentals_cancelled_has_date CHECK (status <> 'CANCELLED' OR cancelled_at IS NOT NULL)
);
CREATE UNIQUE INDEX rentals_idempotency_key_uq ON rentals (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX rentals_customer_idx ON rentals (customer_id, created_at DESC);
CREATE INDEX rentals_status_idx ON rentals (status);
CREATE INDEX rentals_pickup_idx ON rentals (pickup_date);
CREATE INDEX rentals_hold_idx ON rentals (hold_expires_at) WHERE hold_expires_at IS NOT NULL;

-- One row per requested line. Prices and names are snapshots: later catalog edits never change old rentals.
CREATE TABLE rental_items (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id              uuid NOT NULL REFERENCES rentals (id),
  parent_item_id         uuid REFERENCES rental_items (id),
  product_id             uuid NOT NULL REFERENCES products (id),
  variant_id             uuid NOT NULL,
  quantity               integer NOT NULL CHECK (quantity >= 1),
  product_name           text NOT NULL,
  product_sku            text NOT NULL,
  size_label             text NOT NULL,
  daily_price_minor      integer NOT NULL CHECK (daily_price_minor >= 0),
  deposit_per_unit_minor integer NOT NULL CHECK (deposit_per_unit_minor >= 0),
  line_gross_minor       integer NOT NULL CHECK (line_gross_minor >= 0),
  line_discount_minor    integer NOT NULL DEFAULT 0 CHECK (line_discount_minor >= 0),
  line_deposit_minor     integer NOT NULL CHECK (line_deposit_minor >= 0),
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rental_items_variant_fk FOREIGN KEY (variant_id, product_id)
    REFERENCES product_variants (id, product_id),
  CONSTRAINT rental_items_not_own_parent CHECK (parent_item_id IS NULL OR parent_item_id <> id),
  CONSTRAINT rental_items_discount_le_gross CHECK (line_discount_minor <= line_gross_minor)
);
CREATE INDEX rental_items_rental_idx ON rental_items (rental_id);
CREATE INDEX rental_items_product_idx ON rental_items (product_id);

-- THE double-booking guard. One row = one physical unit is busy during [block_start, block_end).
-- For a rental the window already includes the turnaround buffers snapshotted at booking time.
-- block_end NULL = open-ended (for example, a unit sent for repair with no known return date).
-- Released rows stay as history but no longer take part in the exclusion constraint.
CREATE TABLE unit_occupancies (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  unit_id         uuid NOT NULL REFERENCES costume_units (id),
  kind            occupancy_kind NOT NULL,
  rental_item_id  uuid REFERENCES rental_items (id),
  block_start     timestamptz NOT NULL,
  block_end       timestamptz,
  reason          text,
  created_by_type actor_type NOT NULL DEFAULT 'SYSTEM',
  created_by_id   uuid,
  released_at     timestamptz,
  released_reason text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT unit_occupancies_range_valid CHECK (block_end IS NULL OR block_end > block_start),
  CONSTRAINT unit_occupancies_rental_link CHECK ((kind = 'RENTAL') = (rental_item_id IS NOT NULL)),
  CONSTRAINT unit_occupancies_no_overlap EXCLUDE USING gist (
    unit_id WITH =,
    tstzrange(block_start, block_end, '[)') WITH &&
  ) WHERE (released_at IS NULL)
);
CREATE INDEX unit_occupancies_item_idx ON unit_occupancies (rental_item_id) WHERE released_at IS NULL;
CREATE INDEX unit_occupancies_unit_start_idx ON unit_occupancies (unit_id, block_start);

-- Every status change of a rental or unit, append-only.
CREATE TABLE status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type history_entity NOT NULL,
  entity_id   uuid NOT NULL,
  from_status text,
  to_status   text NOT NULL,
  actor_type  actor_type NOT NULL,
  actor_id    uuid,
  reason      text,
  comment     text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX status_history_entity_idx ON status_history (entity_type, entity_id, created_at);
CREATE TRIGGER status_history_append_only
  BEFORE UPDATE OR DELETE ON status_history
  FOR EACH ROW EXECUTE FUNCTION forbid_modification();

-- Transactional outbox: rows are written in the same transaction as the real change and sent later.
-- UNIQUE (channel, dedupe_key) makes re-processing of the same event a no-op.
-- recipient_user_id NULL on the admin channel means "all active admins".
CREATE TABLE notifications (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel           notification_channel NOT NULL,
  event_type        text NOT NULL,
  rental_id         uuid REFERENCES rentals (id),
  recipient_user_id uuid REFERENCES users (id),
  payload           jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key        text NOT NULL,
  status            notification_status NOT NULL DEFAULT 'PENDING',
  attempts          integer NOT NULL DEFAULT 0,
  last_error        text,
  send_after        timestamptz NOT NULL DEFAULT now(),
  locked_until      timestamptz,
  sent_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notifications_dedupe_uq UNIQUE (channel, dedupe_key),
  CONSTRAINT notifications_client_has_recipient CHECK (
    channel <> 'TELEGRAM_CLIENT' OR recipient_user_id IS NOT NULL
  )
);
CREATE INDEX notifications_due_idx ON notifications (send_after) WHERE status = 'PENDING';
CREATE INDEX notifications_rental_idx ON notifications (rental_id);

-- Delivery data entered at booking time. Nova Poshta API fields (document refs) arrive with that integration.
CREATE TABLE deliveries (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rental_id            uuid NOT NULL UNIQUE REFERENCES rentals (id),
  -- Nova Poshta
  recipient_name       text,
  recipient_phone      text,
  city                 text,
  warehouse            text,
  outgoing_ttn         text,
  outgoing_status      text,
  outgoing_shipped_at  timestamptz,
  outgoing_delivered_at timestamptz,
  return_ttn           text,
  return_status        text,
  return_shipped_at    timestamptz,
  return_received_at   timestamptz,
  -- Self-pickup (no TTN)
  pickup_address       text,
  pickup_planned_at    timestamptz,
  return_planned_at    timestamptz,
  pickup_actual_at     timestamptz,
  return_actual_at     timestamptz,
  contact_instructions text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX deliveries_outgoing_ttn_uq ON deliveries (outgoing_ttn) WHERE outgoing_ttn IS NOT NULL;
CREATE UNIQUE INDEX deliveries_return_ttn_uq ON deliveries (return_ttn) WHERE return_ttn IS NOT NULL;

CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER customers_updated_at BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER rentals_updated_at BEFORE UPDATE ON rentals FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER deliveries_updated_at BEFORE UPDATE ON deliveries FOR EACH ROW EXECUTE FUNCTION set_updated_at();
