-- Part 1/3: extensions, catalog and physical inventory.
--
-- Conventions
--   * Money is stored as integer minor units (kopiykas, UAH): 12 500 = 125.00 UAH.
--   * Instants are timestamptz. Business dates (pickup/return) are Europe/Kyiv calendar dates.
--   * Primary language (Ukrainian) lives in plain columns, other languages in `translations` jsonb.
--   * Important records are never cascade-deleted: archive with a flag or timestamp instead.

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TYPE product_kind AS ENUM ('COSTUME', 'ACCESSORY');
CREATE TYPE media_kind AS ENUM ('IMAGE', 'VIDEO');
CREATE TYPE unit_status AS ENUM (
  'AVAILABLE', 'RESERVED', 'RENTED', 'AWAITING_INSPECTION',
  'CLEANING', 'REPAIR', 'DAMAGED', 'RETIRED'
);

CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

-- Categories are data, not code: the admin panel creates and reorders them.
CREATE TABLE categories (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id    uuid REFERENCES categories (id),
  slug         text NOT NULL UNIQUE,
  name         text NOT NULL,
  description  text,
  translations jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order   integer NOT NULL DEFAULT 0,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT categories_not_own_parent CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX categories_parent_idx ON categories (parent_id);

-- A product is a TYPE of costume or accessory. Physical items live in costume_units.
CREATE TABLE products (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                  product_kind NOT NULL DEFAULT 'COSTUME',
  category_id           uuid REFERENCES categories (id),
  sku                   text NOT NULL UNIQUE,
  slug                  text UNIQUE,
  name                  text NOT NULL,
  description           text,
  color                 text,
  care_instructions     text,
  attributes            jsonb NOT NULL DEFAULT '{}'::jsonb,
  translations          jsonb NOT NULL DEFAULT '{}'::jsonb,
  daily_price_minor     integer NOT NULL CHECK (daily_price_minor >= 0),
  deposit_minor         integer NOT NULL DEFAULT 0 CHECK (deposit_minor >= 0),
  min_rental_days       integer NOT NULL DEFAULT 1 CHECK (min_rental_days >= 1),
  max_rental_days       integer,
  -- Per-product turnaround buffers; NULL means "use the global business setting".
  buffer_before_minutes integer CHECK (buffer_before_minutes IS NULL OR buffer_before_minutes >= 0),
  buffer_after_minutes  integer CHECK (buffer_after_minutes IS NULL OR buffer_after_minutes >= 0),
  is_published          boolean NOT NULL DEFAULT false,
  is_featured           boolean NOT NULL DEFAULT false,
  seo_title             text,
  seo_description       text,
  archived_at           timestamptz,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT products_rental_days_range CHECK (max_rental_days IS NULL OR max_rental_days >= min_rental_days)
);
CREATE INDEX products_category_idx ON products (category_id) WHERE archived_at IS NULL;
CREATE INDEX products_published_idx ON products (is_published) WHERE archived_at IS NULL;

-- Size / height options. Every unit belongs to exactly one variant of its own product.
CREATE TABLE product_variants (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id        uuid NOT NULL REFERENCES products (id),
  size_label        text NOT NULL,
  height_from_cm    integer CHECK (height_from_cm IS NULL OR height_from_cm > 0),
  height_to_cm      integer,
  -- Optional overrides of the product price and deposit for this size.
  daily_price_minor integer CHECK (daily_price_minor IS NULL OR daily_price_minor >= 0),
  deposit_minor     integer CHECK (deposit_minor IS NULL OR deposit_minor >= 0),
  sort_order        integer NOT NULL DEFAULT 0,
  is_active         boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_variants_size_unique UNIQUE (product_id, size_label),
  CONSTRAINT product_variants_id_product_unique UNIQUE (id, product_id),
  CONSTRAINT product_variants_height_range CHECK (
    height_from_cm IS NULL OR height_to_cm IS NULL OR height_to_cm >= height_from_cm
  )
);

CREATE TABLE product_media (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id  uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  kind        media_kind NOT NULL DEFAULT 'IMAGE',
  storage_key text NOT NULL,
  alt         text,
  is_primary  boolean NOT NULL DEFAULT false,
  sort_order  integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_media_primary_is_image CHECK (NOT is_primary OR kind = 'IMAGE')
);
CREATE UNIQUE INDEX product_media_one_primary ON product_media (product_id) WHERE is_primary;
CREATE INDEX product_media_product_idx ON product_media (product_id, sort_order);

-- Kit contents (coat, hat, beard, mittens, staff...). Required parts are part of the base price.
CREATE TABLE product_components (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id  uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  name        text NOT NULL,
  quantity    integer NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  is_required boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 0
);
CREATE INDEX product_components_product_idx ON product_components (product_id, sort_order);

-- Optional rentable add-ons offered with a costume. An accessory is itself a product of kind ACCESSORY
-- with its own price, variants and units, so its availability is checked like any other item.
CREATE TABLE product_accessory_links (
  product_id           uuid NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  accessory_product_id uuid NOT NULL REFERENCES products (id),
  sort_order           integer NOT NULL DEFAULT 0,
  PRIMARY KEY (product_id, accessory_product_id),
  CONSTRAINT product_accessory_links_distinct CHECK (product_id <> accessory_product_id)
);

CREATE FUNCTION check_accessory_link() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT kind FROM products WHERE id = NEW.accessory_product_id) IS DISTINCT FROM 'ACCESSORY' THEN
    RAISE EXCEPTION 'accessory_product_id must reference a product of kind ACCESSORY'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER product_accessory_links_kind
  BEFORE INSERT OR UPDATE ON product_accessory_links
  FOR EACH ROW EXECUTE FUNCTION check_accessory_link();

-- One row per physical item (DIN-001, DIN-002...). Availability is decided per unit, never per product.
-- `status` is the current physical/operational state; time-based occupancy lives in unit_occupancies.
CREATE TABLE costume_units (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id          uuid NOT NULL REFERENCES products (id),
  variant_id          uuid NOT NULL,
  inventory_number    text NOT NULL UNIQUE,
  status              unit_status NOT NULL DEFAULT 'AVAILABLE',
  condition_notes     text,
  kit_notes           text,
  location            text,
  acquired_at         date,
  purchase_cost_minor integer CHECK (purchase_cost_minor IS NULL OR purchase_cost_minor >= 0),
  last_cleaned_at     timestamptz,
  admin_notes         text,
  retired_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- The variant must belong to the same product as the unit.
  CONSTRAINT costume_units_variant_fk FOREIGN KEY (variant_id, product_id)
    REFERENCES product_variants (id, product_id),
  CONSTRAINT costume_units_retired_has_date CHECK (status <> 'RETIRED' OR retired_at IS NOT NULL)
);
CREATE INDEX costume_units_product_variant_idx ON costume_units (product_id, variant_id, inventory_number);
CREATE INDEX costume_units_status_idx ON costume_units (status);

CREATE TRIGGER categories_updated_at BEFORE UPDATE ON categories FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER products_updated_at BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER product_variants_updated_at BEFORE UPDATE ON product_variants FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER costume_units_updated_at BEFORE UPDATE ON costume_units FOR EACH ROW EXECUTE FUNCTION set_updated_at();
