-- 2NF: Remove partial dependencies on the composite key (org_id, order_id, line_num).
-- Order attributes depend only on (org_id, order_id); product attributes depend only on (org_id, product_id).
CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.products_2nf (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  latest_price_cents INTEGER NOT NULL CHECK (latest_price_cents > 0),
  PRIMARY KEY (org_id, product_id)
);

CREATE TABLE IF NOT EXISTS staging.order_items_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_num INTEGER NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  PRIMARY KEY (org_id, order_id, line_num),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES staging.products_2nf (org_id, product_id)
);

INSERT INTO staging.orders_2nf (
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_num
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO staging.products_2nf (
  org_id,
  product_id,
  product_name,
  category_name,
  latest_price_cents
)
SELECT DISTINCT ON (org_id, product_id)
  org_id,
  product_id,
  product_name,
  category_name,
  unit_price_cents
FROM staging.sales_1nf
ORDER BY org_id, product_id, order_date DESC, line_num DESC
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO staging.order_items_2nf (
  org_id,
  order_id,
  line_num,
  product_id,
  quantity,
  unit_price_cents
)
SELECT
  org_id,
  order_id,
  line_num,
  product_id,
  quantity,
  unit_price_cents
FROM staging.sales_1nf
ON CONFLICT (org_id, order_id, line_num) DO NOTHING;
