-- Stockroom Inventory Capstone: Clean 3NF Multi-Tenant Schema

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  company_name TEXT NOT NULL,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier = 'shared'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'PKR', 'EUR', 'GBP')),
  fiscal_year_start_month INT NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  po_approval_threshold_cents BIGINT NOT NULL DEFAULT 50000 CHECK (po_approval_threshold_cents >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.suppliers (
  org_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  supplier_name TEXT NOT NULL,
  contact_name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  lead_time_days INT NOT NULL DEFAULT 3 CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms TEXT NOT NULL DEFAULT 'Net-15',
  notes TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, supplier_id)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL DEFAULT 'General',
  unit_label TEXT NOT NULL DEFAULT 'unit',
  supplier_id TEXT NOT NULL,
  unit_cost_cents BIGINT NOT NULL CHECK (unit_cost_cents >= 0),
  reorder_point INT NOT NULL DEFAULT 10 CHECK (reorder_point >= 0),
  reorder_qty INT NOT NULL DEFAULT 25 CHECK (reorder_qty > 0),
  notes TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.suppliers (org_id, supplier_id)
    ON DELETE RESTRICT
);

-- Append-only ledger: stock on hand is ALWAYS derived from SUM(delta_qty).
CREATE TABLE IF NOT EXISTS public.stock_movements (
  org_id TEXT NOT NULL,
  movement_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('opening', 'receipt', 'sale', 'adjustment', 'return')),
  delta_qty INT NOT NULL CHECK (delta_qty <> 0),
  reference_type TEXT NOT NULL DEFAULT 'manual',
  reference_id TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.purchase_orders (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  supplier_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_approval', 'approved', 'rejected', 'received', 'cancelled')),
  total_cents BIGINT NOT NULL CHECK (total_cents >= 0),
  notes TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL,
  approved_by TEXT,
  workflow_instance_id TEXT,
  reminder_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id)
    REFERENCES public.suppliers (org_id, supplier_id)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.purchase_order_lines (
  org_id TEXT NOT NULL,
  po_id TEXT NOT NULL,
  line_num INT NOT NULL CHECK (line_num > 0),
  product_id TEXT NOT NULL,
  qty_ordered INT NOT NULL CHECK (qty_ordered > 0),
  unit_cost_cents BIGINT NOT NULL CHECK (unit_cost_cents >= 0),
  qty_received INT NOT NULL DEFAULT 0 CHECK (qty_received >= 0),
  PRIMARY KEY (org_id, po_id, line_num),
  FOREIGN KEY (org_id, po_id)
    REFERENCES public.purchase_orders (org_id, po_id)
    ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id)
    REFERENCES public.products (org_id, product_id)
    ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  doc_type TEXT NOT NULL DEFAULT 'supplier_policy',
  source_hash TEXT NOT NULL,
  passage_count INT NOT NULL CHECK (passage_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INT NOT NULL CHECK (line > 0),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.inventory_imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'cancelled')),
  total_rows INT NOT NULL CHECK (total_rows >= 0),
  applied_rows INT NOT NULL DEFAULT 0 CHECK (applied_rows >= 0),
  failed_rows INT NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  requested_by TEXT NOT NULL,
  error_summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.inventory_import_errors (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_num INT NOT NULL CHECK (row_num > 0),
  sku TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_num),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.inventory_imports (org_id, import_id)
    ON DELETE CASCADE
);

-- Append-only security & mutation audit trail.
CREATE TABLE IF NOT EXISTS public.audit_logs (
  org_id TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'service')),
  role TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  request_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'confirmation_required', 'error', 'service_run')),
  reason_code TEXT NOT NULL,
  duration_ms INT NOT NULL CHECK (duration_ms >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_products_org_supplier
  ON public.products (org_id, supplier_id);

CREATE INDEX IF NOT EXISTS idx_stock_movements_org_product
  ON public.stock_movements (org_id, product_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_org_status
  ON public.purchase_orders (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_policy_passages_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created
  ON public.audit_logs (org_id, created_at DESC);
