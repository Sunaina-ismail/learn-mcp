-- 1NF: Eliminate repeating groups and multi-valued cells so every column holds one atomic value.
CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_num INTEGER NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  PRIMARY KEY (org_id, order_id, line_num)
);

INSERT INTO staging.sales_1nf (
  org_id,
  order_id,
  line_num,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_city,
  product_id,
  product_name,
  category_name,
  quantity,
  unit_price_cents
)
SELECT
  fs.org_id,
  fs.order_id,
  item.line_num::INTEGER,
  fs.order_date,
  fs.order_status,
  fs.customer_id,
  fs.customer_name,
  fs.customer_city,
  BTRIM(item.product_id),
  BTRIM(item.product_name),
  BTRIM(item.category_name),
  BTRIM(item.quantity)::INTEGER,
  BTRIM(item.unit_price_cents)::INTEGER
FROM staging.flat_sales fs
CROSS JOIN LATERAL unnest(
  string_to_array(fs.product_ids, ','),
  string_to_array(fs.product_names, ','),
  string_to_array(fs.category_names, ','),
  string_to_array(fs.quantities, ','),
  string_to_array(fs.unit_prices_cents, ',')
) WITH ORDINALITY AS item(
  product_id,
  product_name,
  category_name,
  quantity,
  unit_price_cents,
  line_num
)
ON CONFLICT (org_id, order_id, line_num) DO NOTHING;
