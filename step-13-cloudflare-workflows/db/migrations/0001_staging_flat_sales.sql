CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  org_id TEXT NOT NULL,
  row_num INTEGER NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_ids TEXT NOT NULL,
  product_names TEXT NOT NULL,
  category_names TEXT NOT NULL,
  quantities TEXT NOT NULL,
  unit_prices_cents TEXT NOT NULL,
  PRIMARY KEY (org_id, row_num)
);

-- Seed 1 year of flat spreadsheet rows for org_demo with deliberate normalization anomalies:
-- 1) Multi-valued comma-separated cells (violates 1NF) on rows 1, 4, 8, 12, 16, 20.
-- 2) Customer city drift: cust_karachi_foods appears with 'Karachi' in most rows and 'Lahore' in row 14 (update anomaly).
-- 3) Price contradiction: prod_oil_1l appears at 850, 900, and 875 cents across historical/flat entries.
INSERT INTO staging.flat_sales (
  org_id,
  row_num,
  order_id,
  order_date,
  order_status,
  customer_id,
  customer_name,
  customer_city,
  product_ids,
  product_names,
  category_names,
  quantities,
  unit_prices_cents
)
VALUES
  ('org_demo', 1,  'ord_2025_1201', DATE '2025-12-08', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'Karachi',   'prod_rice_5kg, prod_oil_1l',    'Basmati Rice 5kg, Sunflower Oil 1L', 'Grains, Oils',      '10, 15', '1250, 850'),
  ('org_demo', 2,  'ord_2025_1202', DATE '2025-12-19', 'delivered', 'cust_lahore_mart',   'Lahore Mart',   'Lahore',    'prod_spice_turm',               'Organic Turmeric 500g',              'Spices',            '24',     '420'),
  ('org_demo', 3,  'ord_2026_0101', DATE '2026-01-11', 'delivered', 'cust_isb_grocers',   'Islamabad Grocers', 'Islamabad', 'prod_tea_1kg',              'Assam Black Tea 1kg',                'Beverages',         '18',     '1100'),
  ('org_demo', 4,  'ord_2026_0102', DATE '2026-01-24', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'Karachi',   'prod_flour_10kg, prod_spice_cumin', 'Chakki Atta 10kg, Roasted Cumin 500g', 'Grains, Spices', '12, 10', '980, 610'),
  ('org_demo', 5,  'ord_2026_0201', DATE '2026-02-07', 'delivered', 'cust_multan_traders','Multan Traders','Multan',    'prod_ghee_2kg',                 'Pure Desi Ghee 2kg',                 'Oils',              '8',      '2400'),
  ('org_demo', 6,  'ord_2026_0202', DATE '2026-02-18', 'delivered', 'cust_faisal_bazar',  'Faisalabad Bazar', 'Faisalabad', 'prod_rice_5kg',            'Basmati Rice 5kg',                   'Grains',            '20',     '1250'),
  ('org_demo', 7,  'ord_2026_0301', DATE '2026-03-09', 'delivered', 'cust_lahore_mart',   'Lahore Mart',   'Lahore',    'prod_coffee_500g',              'Roasted Coffee Beans 500g',          'Beverages',         '14',     '1650'),
  ('org_demo', 8,  'ord_2026_0302', DATE '2026-03-22', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'Karachi',   'prod_oil_1l, prod_spice_turm',  'Sunflower Oil 1L, Organic Turmeric 500g', 'Oils, Spices',  '30, 12', '850, 420'),
  ('org_demo', 9,  'ord_2026_0401', DATE '2026-04-05', 'delivered', 'cust_quetta_supply', 'Quetta Supply Co', 'Quetta', 'prod_lentils_2kg',              'Red Masoor Lentils 2kg',             'Grains',            '25',     '540'),
  ('org_demo', 10, 'ord_2026_0402', DATE '2026-04-19', 'cancelled', 'cust_isb_grocers',   'Islamabad Grocers', 'Islamabad', 'prod_ghee_2kg',             'Pure Desi Ghee 2kg',                 'Oils',              '4',      '2400'),
  ('org_demo', 11, 'ord_2026_0501', DATE '2026-05-12', 'delivered', 'cust_multan_traders','Multan Traders','Multan',    'prod_rice_5kg',                 'Basmati Rice 5kg',                   'Grains',            '16',     '1300'),
  ('org_demo', 12, 'ord_2026_0502', DATE '2026-05-26', 'delivered', 'cust_lahore_mart',   'Lahore Mart',   'Lahore',    'prod_tea_1kg, prod_sugar_5kg',  'Assam Black Tea 1kg, Cane Sugar 5kg','Beverages, Grains', '15, 20', '1100, 760'),
  ('org_demo', 13, 'ord_2026_0601', DATE '2026-06-14', 'delivered', 'cust_faisal_bazar',  'Faisalabad Bazar', 'Faisalabad', 'prod_oil_1l',              'Sunflower Oil 1L',                   'Oils',              '40',     '875'),
  ('org_demo', 14, 'ord_2026_0602', DATE '2026-06-27', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'Lahore',    'prod_spice_cumin',              'Roasted Cumin 500g',                 'Spices',            '22',     '610'),
  ('org_demo', 15, 'ord_2026_0701', DATE '2026-07-10', 'delivered', 'cust_quetta_supply', 'Quetta Supply Co', 'Quetta', 'prod_flour_10kg',               'Chakki Atta 10kg',                   'Grains',            '18',     '980'),
  ('org_demo', 16, 'ord_2026_0702', DATE '2026-07-23', 'delivered', 'cust_isb_grocers',   'Islamabad Grocers', 'Islamabad', 'prod_coffee_500g, prod_tea_1kg', 'Roasted Coffee Beans 500g, Assam Black Tea 1kg', 'Beverages, Beverages', '10, 12', '1700, 1150'),
  ('org_demo', 17, 'ord_2026_0801', DATE '2026-08-08', 'delivered', 'cust_lahore_mart',   'Lahore Mart',   'Lahore',    'prod_oil_1l',                   'Sunflower Oil 1L',                   'Oils',              '35',     '900'),
  ('org_demo', 18, 'ord_2026_0802', DATE '2026-08-21', 'delivered', 'cust_multan_traders','Multan Traders','Multan',    'prod_lentils_2kg',              'Red Masoor Lentils 2kg',             'Grains',            '30',     '540'),
  ('org_demo', 19, 'ord_2026_0901', DATE '2026-09-11', 'delivered', 'cust_karachi_foods', 'Karachi Foods', 'Karachi',   'prod_ghee_2kg',                 'Pure Desi Ghee 2kg',                 'Oils',              '14',     '2500'),
  ('org_demo', 20, 'ord_2026_0902', DATE '2026-09-25', 'delivered', 'cust_faisal_bazar',  'Faisalabad Bazar', 'Faisalabad', 'prod_rice_5kg, prod_sugar_5kg', 'Basmati Rice 5kg, Cane Sugar 5kg', 'Grains, Grains',  '22, 18', '1300, 790'),
  ('org_demo', 21, 'ord_2026_1001', DATE '2026-10-09', 'shipped',   'cust_karachi_foods', 'Karachi Foods', 'Karachi',   'prod_oil_1l',                   'Sunflower Oil 1L',                   'Oils',              '50',     '900'),
  ('org_demo', 22, 'ord_2026_1002', DATE '2026-10-22', 'delivered', 'cust_quetta_supply', 'Quetta Supply Co', 'Quetta', 'prod_spice_turm',               'Organic Turmeric 500g',              'Spices',            '28',     '450'),
  ('org_demo', 23, 'ord_2026_1101', DATE '2026-11-06', 'paid',      'cust_lahore_mart',   'Lahore Mart',   'Lahore',    'prod_coffee_500g',              'Roasted Coffee Beans 500g',          'Beverages',         '20',     '1700'),
  ('org_demo', 24, 'ord_2026_1102', DATE '2026-11-18', 'pending',   'cust_isb_grocers',   'Islamabad Grocers', 'Islamabad', 'prod_rice_5kg',             'Basmati Rice 5kg',                   'Grains',            '25',     '1300')
ON CONFLICT (org_id, row_num) DO NOTHING;
