-- 3NF: Remove transitive dependencies (customer details out of orders; categories out of products).
-- Every table includes org_id in its primary key and every foreign key includes org_id for strict tenant isolation.
-- Deliberate denormalization kept on purpose: order_items.unit_price_cents freezes historical sale price at order time,
-- separate from products.current_price_cents so price changes never overwrite past invoices.

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  city TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, customer_name)
);

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, category_name)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  current_price_cents INTEGER NOT NULL CHECK (current_price_cents > 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id)
    REFERENCES public.categories (org_id, category_id)
    ON UPDATE CASCADE
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'paid', 'shipped', 'delivered', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES public.customers (org_id, customer_id)
    ON UPDATE CASCADE
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_num INTEGER NOT NULL CHECK (line_num > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents > 0),
  PRIMARY KEY (org_id, order_id, line_num),
  FOREIGN KEY (org_id, order_id)
    REFERENCES public.orders (org_id, order_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON UPDATE CASCADE
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_orders_org_date
  ON public.orders (org_id, order_date DESC);

CREATE INDEX IF NOT EXISTS idx_order_items_org_product
  ON public.order_items (org_id, product_id);

-- Canonical 3NF seed for org_demo (resolving the flat-table customer city anomaly cleanly).
INSERT INTO public.customers (org_id, customer_id, customer_name, city)
VALUES
  ('org_demo', 'cust_karachi_foods',  'Karachi Foods',     'Karachi'),
  ('org_demo', 'cust_lahore_mart',    'Lahore Mart',       'Lahore'),
  ('org_demo', 'cust_isb_grocers',    'Islamabad Grocers', 'Islamabad'),
  ('org_demo', 'cust_multan_traders', 'Multan Traders',    'Multan'),
  ('org_demo', 'cust_faisal_bazar',   'Faisalabad Bazar',  'Faisalabad'),
  ('org_demo', 'cust_quetta_supply',  'Quetta Supply Co',  'Quetta')
ON CONFLICT (org_id, customer_id) DO NOTHING;

INSERT INTO public.categories (org_id, category_id, category_name)
VALUES
  ('org_demo', 'cat_grains',    'Grains'),
  ('org_demo', 'cat_oils',      'Oils'),
  ('org_demo', 'cat_spices',    'Spices'),
  ('org_demo', 'cat_beverages', 'Beverages')
ON CONFLICT (org_id, category_id) DO NOTHING;

INSERT INTO public.products (org_id, product_id, category_id, sku, product_name, current_price_cents)
VALUES
  ('org_demo', 'prod_rice_5kg',    'cat_grains',    'SKU-RICE-5KG',   'Basmati Rice 5kg',          1300),
  ('org_demo', 'prod_flour_10kg',  'cat_grains',    'SKU-ATTA-10KG',  'Chakki Atta 10kg',          980),
  ('org_demo', 'prod_lentils_2kg', 'cat_grains',    'SKU-MASOOR-2KG', 'Red Masoor Lentils 2kg',    540),
  ('org_demo', 'prod_sugar_5kg',   'cat_grains',    'SKU-SUGAR-5KG',  'Cane Sugar 5kg',            790),
  ('org_demo', 'prod_oil_1l',      'cat_oils',      'SKU-OIL-1L',     'Sunflower Oil 1L',          900),
  ('org_demo', 'prod_ghee_2kg',    'cat_oils',      'SKU-GHEE-2KG',   'Pure Desi Ghee 2kg',        2500),
  ('org_demo', 'prod_spice_turm',  'cat_spices',    'SKU-TURM-500G',  'Organic Turmeric 500g',     450),
  ('org_demo', 'prod_spice_cumin', 'cat_spices',    'SKU-CUMIN-500G', 'Roasted Cumin 500g',        610),
  ('org_demo', 'prod_tea_1kg',     'cat_beverages', 'SKU-TEA-1KG',    'Assam Black Tea 1kg',       1150),
  ('org_demo', 'prod_coffee_500g', 'cat_beverages', 'SKU-COFF-500G',  'Roasted Coffee Beans 500g', 1700)
ON CONFLICT (org_id, product_id) DO NOTHING;

INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
  o.org_id,
  o.order_id,
  o.customer_id,
  o.order_date,
  o.order_status
FROM staging.orders_2nf o
WHERE o.org_id = 'org_demo'
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO public.order_items (org_id, order_id, line_num, product_id, quantity, unit_price_cents)
SELECT
  oi.org_id,
  oi.order_id,
  oi.line_num,
  oi.product_id,
  oi.quantity,
  oi.unit_price_cents
FROM staging.order_items_2nf oi
WHERE oi.org_id = 'org_demo'
ON CONFLICT (org_id, order_id, line_num) DO NOTHING;
