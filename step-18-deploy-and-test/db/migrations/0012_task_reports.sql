-- Step 14: Extend sales_reports to back MCP Tasks (io.modelcontextprotocol/tasks)
-- with progress tracking, input_required confirmations, and task cancellation.

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS range_months INTEGER NOT NULL DEFAULT 12 CHECK (range_months BETWEEN 1 AND 36),
  ADD COLUMN IF NOT EXISTS progress_percent INTEGER NOT NULL DEFAULT 0 CHECK (progress_percent BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS progress_message TEXT NOT NULL DEFAULT 'Queued workflow execution.',
  ADD COLUMN IF NOT EXISTS input_request_key TEXT,
  ADD COLUMN IF NOT EXISTS input_requests JSONB;

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('running', 'waiting_input', 'waiting_approval', 'published', 'refused', 'cancelled', 'failed'));
