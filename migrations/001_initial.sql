CREATE TABLE products (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL,
  search_document tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', name), 'A') ||
    setweight(to_tsvector('english', description), 'B') ||
    setweight(to_tsvector('english', category), 'C')
  ) STORED
);
CREATE INDEX products_search_idx ON products USING gin(search_document);
CREATE INDEX products_category_idx ON products(category, id);

CREATE TABLE variants (
  id uuid PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES products(id),
  sku text NOT NULL UNIQUE,
  size text NOT NULL,
  color text NOT NULL,
  price_cents integer NOT NULL CHECK (price_cents BETWEEN 1 AND 100000000),
  stock_on_hand integer NOT NULL CHECK (stock_on_hand >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= stock_on_hand),
  UNIQUE (product_id, size, color)
);
CREATE INDEX variants_product_price_idx ON variants(product_id, price_cents, id);
CREATE INDEX variants_available_idx ON variants(product_id, price_cents, id) WHERE stock_on_hand > reserved;

CREATE TABLE carts (
  id uuid PRIMARY KEY,
  customer_id text NOT NULL,
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE cart_items (
  cart_id uuid NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  variant_id uuid NOT NULL REFERENCES variants(id),
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  PRIMARY KEY (cart_id, variant_id)
);

CREATE TABLE promos (
  code text PRIMARY KEY CHECK (code = upper(code)),
  kind text NOT NULL CHECK (kind IN ('percentage', 'fixed')),
  value integer NOT NULL CHECK (value > 0 AND (kind <> 'percentage' OR value <= 100)),
  expires_at timestamptz NOT NULL,
  usage_limit integer NOT NULL CHECK (usage_limit > 0),
  claimed_uses integer NOT NULL DEFAULT 0 CHECK (claimed_uses BETWEEN 0 AND usage_limit)
);

CREATE TABLE orders (
  id uuid PRIMARY KEY,
  cart_id uuid NOT NULL UNIQUE REFERENCES carts(id),
  customer_id text NOT NULL,
  email text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','paid','shipped','delivered','cancelled','refunded')),
  reservation_state text NOT NULL CHECK (reservation_state IN ('active','consumed','released')),
  expires_at timestamptz NOT NULL,
  payment_reference uuid NOT NULL UNIQUE,
  payment_refunded_at timestamptz,
  promo_code text REFERENCES promos(code),
  subtotal_cents bigint NOT NULL CHECK (subtotal_cents > 0),
  discount_cents bigint NOT NULL CHECK (discount_cents BETWEEN 0 AND subtotal_cents),
  total_cents bigint NOT NULL CHECK (total_cents = subtotal_cents - discount_cents),
  currency text NOT NULL DEFAULT 'AED' CHECK (currency = 'AED'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  paid_at timestamptz,
  CHECK ((status = 'pending' AND reservation_state = 'active' AND paid_at IS NULL) OR
         (status = 'cancelled' AND reservation_state = 'released' AND paid_at IS NULL) OR
         (status IN ('paid','shipped','delivered','refunded') AND reservation_state = 'consumed' AND paid_at IS NOT NULL))
);
CREATE INDEX orders_expiry_idx ON orders(expires_at, id) WHERE status = 'pending';
CREATE INDEX orders_customer_idx ON orders(customer_id, created_at DESC);
CREATE TABLE order_items (
  order_id uuid NOT NULL REFERENCES orders(id),
  variant_id uuid NOT NULL REFERENCES variants(id),
  product_id uuid NOT NULL REFERENCES products(id),
  sku text NOT NULL,
  product_name text NOT NULL,
  size text NOT NULL,
  color text NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  unit_price_cents integer NOT NULL CHECK (unit_price_cents > 0),
  net_cents bigint NOT NULL CHECK (net_cents BETWEEN 0 AND quantity::bigint * unit_price_cents),
  PRIMARY KEY (order_id, variant_id)
);
CREATE TABLE order_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  from_status text,
  to_status text NOT NULL,
  reason text NOT NULL,
  actor text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX order_history_order_idx ON order_history(order_id, id);

CREATE TABLE idempotency_keys (
  customer_id text NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  response_status integer,
  response_body jsonb,
  PRIMARY KEY (customer_id, key),
  CHECK ((response_status IS NULL) = (response_body IS NULL))
);
CREATE TABLE payment_events (
  event_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  payload_hash text NOT NULL,
  event_type text NOT NULL,
  outcome text,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX payment_events_order_idx ON payment_events(order_id);
CREATE TABLE payment_issues (
  order_id uuid PRIMARY KEY REFERENCES orders(id),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz
);

CREATE TABLE outbox (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  lease_token uuid,
  sent_at timestamptz,
  dead_at timestamptz,
  last_error text,
  UNIQUE (order_id, event_type),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX outbox_ready_idx ON outbox(available_at, id) WHERE sent_at IS NULL AND dead_at IS NULL;

CREATE TABLE sales_daily (
  day date NOT NULL,
  shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 31),
  revenue_cents bigint NOT NULL,
  PRIMARY KEY (day, shard)
);
CREATE TABLE sales_daily_products (
  day date NOT NULL,
  product_id uuid NOT NULL REFERENCES products(id),
  shard smallint NOT NULL CHECK (shard BETWEEN 0 AND 31),
  revenue_cents bigint NOT NULL,
  PRIMARY KEY (day, product_id, shard)
);
