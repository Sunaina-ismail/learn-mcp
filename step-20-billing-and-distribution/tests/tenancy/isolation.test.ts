import { createExecutionContext, env, introspectWorkflow, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import initSql from "../../migrations/0001_init.sql?raw";
import worker from "../../src/index";
import { forTenant } from "../../src/db";
import { cosineSimilarity } from "../../src/embeddings";
import { handleEventsQueueBatch } from "../../src/events";
import {
  createTenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant";
import { getUserStateObjectName, getUserStateStub } from "../../src/user-state";

interface MockOrderRow {
  org_id: string;
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  city: string;
  line_items: number;
  total_units: number;
  total_usd: number;
}

const state = {
  sharedOrgId: "",
  enterpriseOrgId: "",
  routedConnections: [] as string[],
  sharedOrders: [] as MockOrderRow[],
  enterpriseOrders: [] as MockOrderRow[],
  sharedPolicies: [] as Array<{
    org_id: string;
    document_id: string;
    title: string;
    line: number;
    content: string;
    embedding: number[];
  }>,
  enterprisePolicies: [] as Array<{
    org_id: string;
    document_id: string;
    title: string;
    line: number;
    content: string;
    embedding: number[];
  }>,
  settingsByOrg: new Map<
    string,
    { currency: string; fiscal_year_start_month: number; sales_threshold_cents: number }
  >(),
  playbooksByOrg: new Map<
    string,
    {
      sales_targets: string;
      product_terms: string;
      sign_off_steps: string;
      version: number;
      updated_by: string;
      updated_at: string;
    }
  >(),
  orderImportsByKey: new Map<
    string,
    {
      org_id: string;
      import_id: string;
      user_id: string;
      status: "queued" | "processing" | "completed" | "completed_with_errors" | "refused";
      refused_reason: string | null;
      total_rows: number;
      total_batches: number;
      created_at: string;
      finished_at: string | null;
    }
  >(),
  orderImportRowsByKey: new Map<
    string,
    Map<
      number,
      {
        org_id: string;
        import_id: string;
        row_num: number;
        status: "pending" | "succeeded" | "failed" | "refused";
        order_id: string | null;
        error_message: string | null;
      }
    >
  >(),
  importedOrderIdByKey: new Map<string, string>(),
  salesReportsByKey: new Map<
    string,
    {
      org_id: string;
      report_id: string;
      user_id: string;
      fiscal_year: number;
      range_months: number;
      status:
        | "running"
        | "waiting_input"
        | "waiting_approval"
        | "published"
        | "refused"
        | "cancelled"
        | "failed";
      current_step: string;
      progress_percent: number;
      progress_message: string;
      input_request_key: string | null;
      input_requests: Record<string, unknown> | null;
      report_data: Record<string, unknown>;
      summary_text: string;
      approved_by_user_id: string | null;
      approved_at: string | null;
      published_at: string | null;
      refused_reason: string | null;
      error_message: string | null;
      created_at: string;
      updated_at: string;
    }
  >(),
  eventSeq: 0,
  eventOutbox: [] as Array<{
    seq: number;
    org_id: string;
    event_id: string;
    event_name: "order.created" | "sales.threshold_reached";
    payload: Record<string, unknown>;
    created_at: string;
    published_at: string | null;
    delivery_attempts: number;
    last_error: string | null;
  }>,
};

vi.mock("pg", () => {
  class MockPgClient {
    private connStr: string;
    private currentTenantId: string | null = null;

    constructor(config: { connectionString: string }) {
      this.connStr = config.connectionString;
      state.routedConnections.push(config.connectionString);
    }

    on(_event: string, _listener: (...args: unknown[]) => void): this {
      return this;
    }

    async connect(): Promise<void> {}
    async end(): Promise<void> {}

    private rowsForDb(): MockOrderRow[] {
      return this.connStr.includes("/stockroom_enterprise")
        ? state.enterpriseOrders
        : state.sharedOrders;
    }

    private policiesForDb() {
      return this.connStr.includes("/stockroom_enterprise")
        ? state.enterprisePolicies
        : state.sharedPolicies;
    }

    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();

      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        if (normalized !== "BEGIN") this.currentTenantId = null;
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("SELECT set_config('app.tenant_id'")) {
        this.currentTenantId = String(params[0] ?? "");
        return { rows: [{ set_config: this.currentTenantId }], rowCount: 1 };
      }

      const activeOrg = this.currentTenantId;
      if (!activeOrg) {
        // Fail-closed RLS when app.tenant_id is missing.
        return { rows: [], rowCount: 0 };
      }

      if (normalized.includes("FROM public.tenants WHERE org_id = $1")) {
        if (String(params[0]) === state.enterpriseOrgId) {
          return {
            rows: [{ tier: "enterprise", db_binding: "HYPERDRIVE_ENTERPRISE" }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.includes("FROM public.company_settings WHERE org_id = $1")) {
        const saved = state.settingsByOrg.get(activeOrg);
        return { rows: saved ? [saved] : [], rowCount: saved ? 1 : 0 };
      }

      if (normalized.startsWith("INSERT INTO public.company_settings")) {
        state.settingsByOrg.set(String(params[0]), {
          currency: String(params[1]),
          fiscal_year_start_month: Number(params[2]),
          sales_threshold_cents: Number(params[3]),
        });
        return { rows: [], rowCount: 1 };
      }

      // Simulates RLS filtering even on a query that omitted its WHERE clause.
      if (normalized === "SELECT order_id, org_id FROM public.orders") {
        const filtered = this.rowsForDb().filter((o) => o.org_id === activeOrg);
        return { rows: filtered, rowCount: filtered.length };
      }

      if (normalized.includes("FROM public.orders o JOIN public.customers c") && normalized.includes("AND o.order_id = $2")) {
        const targetId = String(params[1]);
        const match = this.rowsForDb().filter(
          (o) => o.org_id === activeOrg && o.order_id === targetId,
        );
        return { rows: match, rowCount: match.length };
      }

      if (normalized.includes("FROM public.order_items oi")) {
        return {
          rows: [
            {
              line_num: 1,
              product_id: "prod_oil_1l",
              product_name: "Sunflower Oil 1L",
              quantity: 2,
              unit_price_cents: 900,
            },
          ],
          rowCount: 1,
        };
      }

      if (normalized.includes("FROM public.orders o JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id JOIN public.order_items oi")) {
        const isEnt = this.connStr.includes("/stockroom_enterprise");
        if (normalized.includes("(o.order_date, o.order_id, oi.line_num) >")) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              order_id: isEnt ? "ord_ent_rpt_1" : "ord_shr_rpt_1",
              order_date: "2026-11-10",
              line_num: 1,
              customer_id: isEnt ? "cust_ent_1" : "cust_shared_1",
              customer_name: isEnt ? "Enterprise Retailer" : "Shared Buyer",
              product_id: isEnt ? "prod_ent_1" : "prod_shared_1",
              product_name: isEnt ? "Enterprise Cryo" : "Shared Rice",
              quantity: 2,
              unit_price_cents: isEnt ? 6400 : 1300,
            },
          ],
          rowCount: 1,
        };
      }

      if (normalized.includes("FROM public.orders o JOIN public.customers c")) {
        const filtered = this.rowsForDb().filter((o) => o.org_id === activeOrg);
        return { rows: filtered, rowCount: filtered.length };
      }

      if (normalized.startsWith("INSERT INTO public.policy_documents")) {
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("DELETE FROM public.policy_passages")) {
        const docId = String(params[1]);
        const target = this.policiesForDb();
        for (let i = target.length - 1; i >= 0; i--) {
          if (target[i]!.org_id === activeOrg && target[i]!.document_id === docId) {
            target.splice(i, 1);
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO public.policy_passages")) {
        const docId = String(params[1]);
        const line = Number(params[2]);
        const content = String(params[3]);
        const embedding = JSON.parse(String(params[4])) as number[];
        this.policiesForDb().push({
          org_id: activeOrg,
          document_id: docId,
          title: docId,
          line,
          content,
          embedding,
        });
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("FROM public.policy_passages pp")) {
        const queryVec = JSON.parse(String(params[0])) as number[];
        const limit = Number(params[2] ?? 3);
        const rows = this.policiesForDb()
          .filter((p) => p.org_id === activeOrg)
          .map((p) => ({
            document_id: p.document_id,
            document_title: p.title,
            line: p.line,
            content: p.content,
            similarity: Number(cosineSimilarity(queryVec, p.embedding).toFixed(4)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, limit);
        return { rows, rowCount: rows.length };
      }

      if (normalized.includes("FROM public.customers WHERE org_id = $1 AND customer_id = $2")) {
        const isEnt = this.connStr.includes("/stockroom_enterprise");
        const custId = String(params[1]);
        const valid = isEnt
          ? custId === "cust_ent_1"
            ? [{ customer_id: "cust_ent_1", customer_name: "Enterprise Retailer", city: "Lahore" }]
            : []
          : custId === "cust_shared_1"
            ? [{ customer_id: "cust_shared_1", customer_name: "Shared Buyer", city: "Karachi" }]
            : [];
        return { rows: valid, rowCount: valid.length };
      }

      if (normalized.includes("SELECT customer_id, customer_name, city FROM public.customers WHERE org_id = $1")) {
        const isEnt = this.connStr.includes("/stockroom_enterprise");
        return {
          rows: isEnt
            ? [{ customer_id: "cust_ent_1", customer_name: "Enterprise Retailer", city: "Lahore" }]
            : [{ customer_id: "cust_shared_1", customer_name: "Shared Buyer", city: "Karachi" }],
          rowCount: 1,
        };
      }

      if (normalized.includes("FROM public.products WHERE org_id = $1 AND product_id = $2 AND is_active = TRUE")) {
        const isEnt = this.connStr.includes("/stockroom_enterprise");
        const prodId = String(params[1]);
        const valid = isEnt
          ? prodId === "prod_ent_1"
            ? [{ product_id: "prod_ent_1", current_price_cents: 6400 }]
            : []
          : prodId === "prod_shared_1"
            ? [{ product_id: "prod_shared_1", current_price_cents: 1300 }]
            : [];
        return { rows: valid, rowCount: valid.length };
      }

      if (normalized.includes("FROM public.products WHERE org_id = $1 AND product_id = ANY($2::text[])")) {
        const isEnt = this.connStr.includes("/stockroom_enterprise");
        const prodIds = new Set((params[1] as string[]) ?? []);
        const valid = isEnt
          ? prodIds.has("prod_ent_1")
            ? [{ product_id: "prod_ent_1", product_name: "Enterprise Cryo", current_price_cents: 6400 }]
            : []
          : prodIds.has("prod_shared_1")
            ? [{ product_id: "prod_shared_1", product_name: "Shared Rice", current_price_cents: 1300 }]
            : [];
        return { rows: valid, rowCount: valid.length };
      }

      if (normalized.startsWith("INSERT INTO public.orders") && normalized.includes("import_id")) {
        const importKey = `${activeOrg}:${String(params[5])}:${Number(params[6])}`;
        if (state.importedOrderIdByKey.has(importKey)) {
          return { rows: [], rowCount: 0 };
        }
        const orderId = String(params[1]);
        state.importedOrderIdByKey.set(importKey, orderId);
        this.rowsForDb().push({
          org_id: activeOrg,
          order_id: orderId,
          order_date: String(params[3]),
          status: String(params[4]),
          customer_id: String(params[2]),
          customer_name: activeOrg === state.enterpriseOrgId ? "Enterprise Retailer" : "Shared Buyer",
          city: activeOrg === state.enterpriseOrgId ? "Lahore" : "Karachi",
          line_items: 1,
          total_units: 1,
          total_usd: 13,
        });
        return { rows: [{ order_id: orderId }], rowCount: 1 };
      }

      if (normalized.includes("SELECT order_id FROM public.orders WHERE org_id = $1 AND import_id = $2 AND import_row_num = $3")) {
        const importKey = `${activeOrg}:${String(params[1])}:${Number(params[2])}`;
        const existingId = state.importedOrderIdByKey.get(importKey);
        return existingId
          ? { rows: [{ order_id: existingId }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }

      if (normalized.includes("SELECT p.product_id, p.sku, p.product_name, c.category_name, p.current_price_cents FROM public.products p")) {
        const isEnt = this.connStr.includes("/stockroom_enterprise");
        return {
          rows: isEnt
            ? [{ product_id: "prod_ent_1", sku: "SKU-ENT-1", product_name: "Enterprise Cryo", category_name: "Cold Chain", current_price_cents: 6400 }]
            : [{ product_id: "prod_shared_1", sku: "SKU-SHR-1", product_name: "Shared Rice", category_name: "Grains", current_price_cents: 1300 }],
          rowCount: 1,
        };
      }

      if (normalized.includes("FROM public.company_playbooks WHERE org_id = $1")) {
        const saved = state.playbooksByOrg.get(activeOrg);
        return { rows: saved ? [saved] : [], rowCount: saved ? 1 : 0 };
      }

      if (normalized.startsWith("INSERT INTO public.company_playbooks")) {
        const targetOrg = String(params[0]);
        if (targetOrg !== activeOrg) {
          throw Object.assign(new Error("new row violates row-level security policy"), {
            code: "42501",
          });
        }
        const existing = state.playbooksByOrg.get(activeOrg);
        const row = {
          sales_targets: String(params[1]),
          product_terms: String(params[2]),
          sign_off_steps: String(params[3]),
          version: existing ? existing.version + 1 : 2,
          updated_by: String(params[4] ?? "admin"),
          updated_at: new Date().toISOString(),
        };
        state.playbooksByOrg.set(activeOrg, row);
        return { rows: [row], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO public.order_imports")) {
        const orgId = String(params[0]);
        if (orgId !== activeOrg) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        const key = `${orgId}:${String(params[1])}`;
        state.orderImportsByKey.set(key, {
          org_id: orgId,
          import_id: String(params[1]),
          user_id: String(params[2]),
          status: "queued",
          refused_reason: null,
          total_rows: Number(params[3]),
          total_batches: Number(params[4]),
          created_at: new Date().toISOString(),
          finished_at: null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("INSERT INTO public.order_import_rows") && normalized.includes("UNNEST($3::int[])")) {
        const orgId = String(params[0]);
        const importId = String(params[1]);
        const rowNums = (params[2] as number[]) ?? [];
        const key = `${orgId}:${importId}`;
        const rowsMap = state.orderImportRowsByKey.get(key) ?? new Map();
        for (const rowNum of rowNums) {
          if (!rowsMap.has(rowNum)) {
            rowsMap.set(rowNum, {
              org_id: orgId,
              import_id: importId,
              row_num: rowNum,
              status: "pending",
              order_id: null,
              error_message: null,
            });
          }
        }
        state.orderImportRowsByKey.set(key, rowsMap);
        return { rows: [], rowCount: rowNums.length };
      }

      if (normalized.includes("FROM public.order_imports WHERE org_id = $1 AND import_id = $2 AND user_id = $3")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const rec = state.orderImportsByKey.get(key);
        if (!rec || rec.user_id !== String(params[2])) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [rec], rowCount: 1 };
      }

      if (normalized.includes("SELECT status FROM public.order_import_rows WHERE org_id = $1 AND import_id = $2 AND row_num = $3")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const row = state.orderImportRowsByKey.get(key)?.get(Number(params[2]));
        return row ? { rows: [{ status: row.status }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("INSERT INTO public.order_import_rows")) {
        const orgId = String(params[0]);
        const importId = String(params[1]);
        const rowNum = Number(params[2]);
        const key = `${orgId}:${importId}`;
        const rowsMap = state.orderImportRowsByKey.get(key) ?? new Map();
        const existing = rowsMap.get(rowNum);
        if (!existing || existing.status === "pending") {
          rowsMap.set(rowNum, {
            org_id: orgId,
            import_id: importId,
            row_num: rowNum,
            status: params[3] as "succeeded" | "failed" | "refused",
            order_id: params[4] ? String(params[4]) : null,
            error_message: params[5] ? String(params[5]) : null,
          });
        }
        state.orderImportRowsByKey.set(key, rowsMap);
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("FROM public.order_import_rows WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const limit = Number(params[2] ?? 26);
        const rows = [...(state.orderImportRowsByKey.get(key)?.values() ?? [])]
          .filter((r) => r.status === "failed" || r.status === "refused")
          .sort((a, b) => a.row_num - b.row_num)
          .slice(0, limit);
        return { rows, rowCount: rows.length };
      }

      if (normalized.includes("FROM public.order_import_rows WHERE org_id = $1 AND import_id = $2")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const all = [...(state.orderImportRowsByKey.get(key)?.values() ?? [])];
        return {
          rows: [
            {
              done_rows: all.filter((r) => r.status === "succeeded").length,
              failed_rows: all.filter((r) => r.status === "failed").length,
              refused_rows: all.filter((r) => r.status === "refused").length,
              pending_rows: all.filter((r) => r.status === "pending").length,
              pending_count: all.filter((r) => r.status === "pending").length,
              failed_count: all.filter((r) => r.status === "failed" || r.status === "refused").length,
              refused_count: all.filter((r) => r.status === "refused").length,
            },
          ],
          rowCount: 1,
        };
      }

      if (normalized.startsWith("UPDATE public.order_import_rows") && normalized.includes("status = 'refused'")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const reason = String(params[2]);
        const rowsMap = state.orderImportRowsByKey.get(key);
        if (rowsMap) {
          for (const row of rowsMap.values()) {
            if (row.status === "pending") {
              row.status = "refused";
              row.error_message = row.error_message ?? reason;
            }
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE public.order_imports") && normalized.includes("refused_reason =")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const rec = state.orderImportsByKey.get(key);
        if (!rec || rec.user_id !== String(params[2])) {
          return { rows: [], rowCount: 0 };
        }
        rec.status = "refused";
        rec.refused_reason = rec.refused_reason ?? String(params[3]);
        rec.finished_at = rec.finished_at ?? new Date().toISOString();
        return { rows: [{ import_id: rec.import_id }], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE public.order_imports")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const rec = state.orderImportsByKey.get(key);
        if (rec) {
          if (normalized.includes("CASE WHEN status = 'queued'")) {
            if (rec.status === "queued") rec.status = "processing";
          } else {
            if (rec.status !== "refused") {
              rec.status = params[2] as "completed" | "completed_with_errors";
            }
            rec.finished_at = rec.finished_at ?? new Date().toISOString();
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("FROM public.orders o JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id JOIN public.order_items oi")) {
        const isEnt = this.connStr.includes("/stockroom_enterprise");
        if (normalized.includes("(o.order_date, o.order_id, oi.line_num) >")) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [
            {
              order_id: isEnt ? "ord_ent_rpt_1" : "ord_shr_rpt_1",
              order_date: "2026-11-10",
              line_num: 1,
              customer_id: isEnt ? "cust_ent_1" : "cust_shared_1",
              customer_name: isEnt ? "Enterprise Retailer" : "Shared Buyer",
              product_id: isEnt ? "prod_ent_1" : "prod_shared_1",
              product_name: isEnt ? "Enterprise Cryo" : "Shared Rice",
              quantity: 2,
              unit_price_cents: isEnt ? 6400 : 1300,
            },
          ],
          rowCount: 1,
        };
      }

      if (normalized.includes("COUNT(DISTINCT o.order_id)::text AS order_count")) {
        return {
          rows: [{ order_count: "1", line_count: "1" }],
          rowCount: 1,
        };
      }

      if (normalized.startsWith("INSERT INTO public.sales_reports")) {
        const orgId = String(params[0]);
        if (orgId !== activeOrg) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        const reportId = String(params[1]);
        const key = `${orgId}:${reportId}`;
        const existing = state.salesReportsByKey.get(key);
        const nowIso = new Date().toISOString();
        if (!existing) {
          state.salesReportsByKey.set(key, {
            org_id: orgId,
            report_id: reportId,
            user_id: String(params[2]),
            fiscal_year: Number(params[3]),
            range_months: Number(params[4] ?? 12),
            status: "running",
            current_step: normalized.includes("'load_orders'") ? "load_orders" : "queued",
            progress_percent: normalized.includes("'load_orders'") ? 10 : 5,
            progress_message: String(params[5] ?? "Queued workflow execution."),
            input_request_key: null,
            input_requests: null,
            report_data: {},
            summary_text: "",
            approved_by_user_id: null,
            approved_at: null,
            published_at: null,
            refused_reason: null,
            error_message: null,
            created_at: nowIso,
            updated_at: nowIso,
          });
        } else if (existing.status === "running") {
          existing.current_step = "load_orders";
          existing.progress_percent = Math.max(existing.progress_percent, 10);
          existing.updated_at = nowIso;
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE public.sales_reports")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const rec = state.salesReportsByKey.get(key);
        if (rec) {
          rec.updated_at = new Date().toISOString();
          if (normalized.includes("status = $3, current_step = $3")) {
            const st = String(params[2]) as "refused" | "cancelled" | "failed";
            const reason = String(params[3]);
            rec.status = st;
            rec.current_step = st;
            rec.progress_message = reason;
            if (st === "failed") rec.error_message = reason;
            else rec.refused_reason = reason;
            rec.input_request_key = null;
            rec.input_requests = null;
          } else if (normalized.includes("'waiting_input'")) {
            if (rec.status === "running") {
              rec.status = "waiting_input";
              rec.current_step = "wait_for_large_report_confirmation";
              rec.progress_percent = 20;
            }
            rec.progress_message = String(params[2]);
            rec.input_request_key = String(params[3]);
            rec.input_requests = JSON.parse(String(params[4])) as Record<string, unknown>;
          } else if (normalized.includes("status = 'running', current_step = 'load_orders'")) {
            rec.status = "running";
            rec.current_step = "load_orders";
            rec.progress_percent = 30;
            rec.progress_message = "Confirmation received. Loading company order history...";
            rec.input_request_key = null;
            rec.input_requests = null;
          } else if (normalized.includes("progress_percent = GREATEST(progress_percent, $3)")) {
            if (rec.status === "running") {
              rec.progress_percent = Math.max(rec.progress_percent, Number(params[2]));
              rec.progress_message = String(params[3]);
            }
          } else if (normalized.includes("status = 'published'")) {
            rec.status = "published";
            rec.current_step = "completed";
            rec.progress_percent = 100;
            rec.progress_message = rec.summary_text || "Published sales report.";
            rec.approved_by_user_id = String(params[2]);
            rec.approved_at = rec.approved_at ?? new Date().toISOString();
            rec.published_at = rec.published_at ?? new Date().toISOString();
            rec.refused_reason = null;
          } else if (normalized.includes("report_data = $3::jsonb")) {
            rec.report_data = JSON.parse(String(params[2])) as Record<string, unknown>;
            rec.summary_text = String(params[3]);
            if (normalized.includes("status = $5")) {
              rec.status = params[4] as "published";
              rec.current_step = String(params[5]);
              rec.progress_percent = Number(params[6]);
              rec.progress_message = String(params[7]);
              rec.approved_by_user_id = rec.approved_by_user_id ?? String(params[8]);
              rec.approved_at = rec.approved_at ?? new Date().toISOString();
              rec.published_at = rec.published_at ?? new Date().toISOString();
            } else {
              if (rec.status === "running") {
                rec.status = "waiting_approval";
                rec.current_step = "wait_for_approval";
              }
              rec.progress_percent = Number(params[4] ?? 85);
              rec.progress_message = String(params[5] ?? "");
            }
          }
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("FROM public.sales_reports WHERE org_id = $1 AND report_id = $2")) {
        const key = `${activeOrg}:${String(params[1])}`;
        const rec = state.salesReportsByKey.get(key);
        return rec ? { rows: [rec], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("INSERT INTO public.event_outbox")) {
        const orgId = String(params[0]);
        if (orgId !== activeOrg) {
          throw Object.assign(new Error("new row violates row-level security policy"), { code: "42501" });
        }
        state.eventSeq += 1;
        state.eventOutbox.push({
          seq: state.eventSeq,
          org_id: orgId,
          event_id: String(params[1]),
          event_name: normalized.includes("'sales.threshold_reached'")
            ? "sales.threshold_reached"
            : "order.created",
          payload: JSON.parse(String(params[2])) as Record<string, unknown>,
          created_at: new Date().toISOString(),
          published_at: null,
          delivery_attempts: 0,
          last_error: null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("SELECT COALESCE(SUM(oi.quantity * oi.unit_price_cents), 0)::text AS total_cents")) {
        const monthPrefix = String(params[1]).slice(0, 7);
        const rows = this.rowsForDb();
        let totalCents = 0;
        for (const o of rows) {
          if (o.status !== "cancelled" && o.order_date.startsWith(monthPrefix)) {
            totalCents += Math.round(o.total_usd * 100);
          }
        }
        return { rows: [{ total_cents: String(totalCents) }], rowCount: 1 };
      }

      if (normalized.includes("SELECT 1 AS exists_flag FROM public.event_outbox")) {
        const month = String(params[1]);
        const threshold = Number(params[2]);
        const hit = state.eventOutbox.some(
          (e) =>
            e.org_id === activeOrg &&
            e.event_name === "sales.threshold_reached" &&
            e.payload.month === month &&
            Number(e.payload.thresholdUsd) === threshold,
        );
        return hit ? { rows: [{ exists_flag: 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (normalized.includes("SELECT COALESCE(MAX(seq), 0)::text AS max_seq FROM public.event_outbox")) {
        const rows = state.eventOutbox.filter((e) => e.org_id === activeOrg);
        const maxSeq = rows.reduce((m, r) => Math.max(m, r.seq), 0);
        return { rows: [{ max_seq: String(maxSeq) }], rowCount: 1 };
      }

      if (normalized.includes("FROM public.event_outbox WHERE")) {
        let rows = state.eventOutbox.filter((e) => e.org_id === activeOrg);
        if (normalized.includes("event_id = ANY($2::text[])")) {
          const ids = new Set((params[1] as string[]) ?? []);
          rows = rows.filter((e) => ids.has(e.event_id)).sort((a, b) => a.seq - b.seq);
          return { rows, rowCount: rows.length };
        }
        if (normalized.includes("ORDER BY seq DESC")) {
          const limit = Number(params[params.length - 1] ?? 21);
          const sorted = [...rows].sort((a, b) => b.seq - a.seq).slice(0, limit);
          return { rows: sorted, rowCount: sorted.length };
        }
        const afterSeq = Number(params[1]);
        const limit = Number(params[params.length - 1] ?? 51);
        const sorted = rows.filter((e) => e.seq > afterSeq).sort((a, b) => a.seq - b.seq).slice(0, limit);
        return { rows: sorted, rowCount: sorted.length };
      }

      if (normalized.startsWith("UPDATE public.event_outbox")) {
        const ids = new Set((params[1] as string[]) ?? []);
        for (const e of state.eventOutbox) {
          if (e.org_id === activeOrg && ids.has(e.event_id)) {
            e.delivery_attempts += 1;
            if (normalized.includes("last_error = $3")) {
              e.last_error = String(params[2]);
            } else {
              e.published_at = e.published_at ?? new Date().toISOString();
            }
          }
        }
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }
  }

  return { Client: MockPgClient };
});

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: {
    skills?: Array<{
      uri: string;
      frontmatter: {
        name: string;
        description: string;
        metadata?: Record<string, string>;
      };
    }>;
    skill?: {
      uri: string;
      frontmatter: {
        name: string;
        description: string;
        metadata?: Record<string, string>;
      };
    };
    tools?: Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
    }>;
    contents?: Array<{ uri: string; text?: string }>;
    messages?: Array<{ content: { text: string } }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    [key: string]: unknown;
  };
  error?: { code: number; message: string };
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

function extractCookieHeader(res: Response): string {
  const raw = res.headers.get("set-cookie");
  if (!raw) return "";
  return raw
    .split(/,(?=\s*[^;=]+=[^;]+)/)
    .map((part) => part.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

async function signUpAndObtainToken(params: {
  name: string;
  email: string;
  password: string;
  clientId: string;
  redirectUri: string;
  afterSignUp?: (email: string) => Promise<void>;
}): Promise<{ token: string }> {
  const signupRes = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      Host: "localhost",
      Origin: "http://localhost",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: params.name,
      email: params.email,
      password: params.password,
    }),
  });
  expect(signupRes.status).toBe(200);
  const cookie = extractCookieHeader(signupRes);
  if (params.afterSignUp) {
    await params.afterSignUp(params.email);
  }

  const { verifier, challenge } = await createPkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", params.clientId);
  authorizeUrl.searchParams.set("redirect_uri", params.redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email notes:read notes:write org:admin");
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authRes = await SELF.fetch(authorizeUrl.toString(), {
    method: "GET",
    headers: { Host: "localhost", Cookie: cookie },
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  const consentLocation = new URL(authRes.headers.get("location")!, "http://localhost");
  const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
    method: "POST",
    headers: {
      Host: "localhost",
      Origin: "http://localhost",
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify({
      accept: true,
      oauth_query: consentLocation.search.slice(1),
    }),
  });
  expect(consentRes.status).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code")!;

  const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: params.redirectUri,
      client_id: params.clientId,
      code_verifier: verifier,
      resource: "http://localhost/mcp",
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return { token: tokenJson.access_token };
}

async function mcpPost(
  body: unknown,
  token?: string,
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; data: JsonRpcResponse }> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const raw = await response.text();
    const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
    return {
      status: response.status,
      data: JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcResponse,
    };
  }
  return {
    status: response.status,
    data: (await response.json()) as JsonRpcResponse,
  };
}

describe("tests/tenancy: multi-tenant isolation suite (shared + enterprise)", () => {
  beforeAll(async () => {
    const statements = initSql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await env.DB.prepare(stmt).run();
    }
  });

  beforeEach(() => {
    state.routedConnections.length = 0;
    state.settingsByOrg.clear();
    state.sharedPolicies.length = 0;
    state.enterprisePolicies.length = 0;
    state.orderImportsByKey.clear();
    state.orderImportRowsByKey.clear();
    state.importedOrderIdByKey.clear();
    state.salesReportsByKey.clear();
    state.eventSeq = 0;
    state.eventOutbox.length = 0;
  });

  it("enforces tenant helper invariants (KV key, DO name, TenantEnvelope)", () => {
    const ctx = { orgId: "org_alpha", userId: "user_1", requestId: "req_1" };
    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey(ctx, "drafts", "ord_1")).toBe("org:org_alpha:drafts:ord_1");
    expect(tenantObjectName(ctx, "rate-limit")).toBe("org:org_alpha:rate-limit");
    expect(createTenantEnvelope(ctx)).toEqual({
      orgId: "org_alpha",
      userId: "user_1",
      requestId: "req_1",
    });
    expect(() => tenantKey(ctx, "../escape")).toThrow();
  });

  it("blocks every cross-tenant path across shared and dedicated tiers, KV, resources, prompts, and member removal", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const dcrRes = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Tenancy Suite Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };

    const sharedAdmin = await signUpAndObtainToken({
      name: "Shared Co Admin",
      email: "admin@shared.pk",
      password: "Password123!",
      clientId,
      redirectUri,
    });
    const enterpriseAdmin = await signUpAndObtainToken({
      name: "Enterprise Co Admin",
      email: "admin@enterprise.pk",
      password: "Password123!",
      clientId,
      redirectUri,
    });
    state.sharedOrgId = (
      await env.DB.prepare(
        `SELECT m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ?`,
      )
        .bind("admin@shared.pk")
        .first<{ orgId: string }>()
    )!.orgId;

    state.enterpriseOrgId = (
      await env.DB.prepare(
        `SELECT m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ?`,
      )
        .bind("admin@enterprise.pk")
        .first<{ orgId: string }>()
    )!.orgId;

    const repToken = await signUpAndObtainToken({
      name: "Shared Rep",
      email: "rep@shared.pk",
      password: "Password123!",
      clientId,
      redirectUri,
      afterSignUp: async (email) => {
        const repUser = await env.DB.prepare(`SELECT id FROM user WHERE email = ?`)
          .bind(email)
          .first<{ id: string }>();
        await env.DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(repUser!.id).run();
        await env.DB.prepare(
          `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`,
        )
          .bind("mem_rep_shared", state.sharedOrgId, repUser!.id, new Date().toISOString())
          .run();
        await env.DB.prepare(`UPDATE session SET activeOrganizationId = ? WHERE userId = ?`)
          .bind(state.sharedOrgId, repUser!.id)
          .run();
      },
    });

    // Seed isolated order data in each tier's database.
    state.sharedOrders = [
      {
        org_id: state.sharedOrgId,
        order_id: "ord_shared_101",
        order_date: "2026-11-20",
        status: "paid",
        customer_id: "cust_s1",
        customer_name: "Shared Buyer",
        city: "Karachi",
        line_items: 1,
        total_units: 2,
        total_usd: 18,
      },
    ];
    state.enterpriseOrders = [
      {
        org_id: state.enterpriseOrgId,
        order_id: "ord_ent_909",
        order_date: "2026-11-25",
        status: "delivered",
        customer_id: "cust_e1",
        customer_name: "Enterprise Retailer",
        city: "Lahore",
        line_items: 1,
        total_units: 2,
        total_usd: 18,
      },
    ];

    // 1. Audit tool schemas: no tool may accept orgId / org_id / userId / user_id.
    const toolsRes = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" }, sharedAdmin.token);
    for (const tool of toolsRes.data.result?.tools ?? []) {
      const propKeys = Object.keys(tool.inputSchema?.properties ?? {});
      expect(propKeys).not.toContain("orgId");
      expect(propKeys).not.toContain("org_id");
      expect(propKeys).not.toContain("userId");
      expect(propKeys).not.toContain("user_id");
    }

    // 2. Shared tenant routes to shared /neondb; enterprise tenant routes to /stockroom_enterprise.
    state.routedConnections.length = 0;
    const sharedList = await mcpPost(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_orders", arguments: { limit: 5 } } },
      sharedAdmin.token,
    );
    expect(sharedList.data.result?.structuredContent?.orders).toHaveLength(1);
    expect(state.routedConnections.every((c) => !c.includes("/stockroom_enterprise"))).toBe(true);

    state.routedConnections.length = 0;
    const entList = await mcpPost(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_orders", arguments: { limit: 5 } } },
      enterpriseAdmin.token,
    );
    expect(entList.data.result?.structuredContent?.orders).toHaveLength(1);
    expect(state.routedConnections.some((c) => c.includes("/stockroom_enterprise"))).toBe(true);

    // 3. Shared admin guesses Enterprise order ID -> identical "Order not found." error.
    const crossOrder = await mcpPost(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_order", arguments: { orderId: "ord_ent_909" } } },
      sharedAdmin.token,
    );
    const missingOrder = await mcpPost(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_order", arguments: { orderId: "ord_does_not_exist" } } },
      sharedAdmin.token,
    );
    expect(crossOrder.data.result?.isError, JSON.stringify(crossOrder.data)).toBe(true);
    expect(crossOrder.data.result?.content?.[0]?.text).toBe("Order not found.");
    expect(crossOrder.data.result?.content?.[0]?.text).toBe(missingOrder.data.result?.content?.[0]?.text);

    // 4. Shared admin guesses Enterprise resource URI (order://ord_ent_909) -> Resource not found error.
    const crossResource = await mcpPost(
      { jsonrpc: "2.0", id: 6, method: "resources/read", params: { uri: "order://ord_ent_909" } },
      sharedAdmin.token,
    );
    expect(crossResource.data.error, JSON.stringify(crossResource.data)).toBeDefined();

    // 5. Prompt is strictly scoped to active company's orgName.
    const promptRes = await mcpPost(
      { jsonrpc: "2.0", id: 7, method: "prompts/get", params: { name: "sales_briefing", arguments: { focus: "month" } } },
      sharedAdmin.token,
    );
    expect(promptRes.data.result?.messages?.[0]?.content?.text).toContain("Shared Co Admin's Company");
    expect(promptRes.data.result?.messages?.[0]?.content?.text).not.toContain("Enterprise Co Admin");

    // 6. KV settings cache isolation: updating Shared Co does not bleed into Enterprise Co.
    const updShared = await mcpPost(
      { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "update_company_settings", arguments: { currency: "PKR", fiscalYearStartMonth: 7 } } },
      sharedAdmin.token,
    );
    expect(updShared.data.result?.structuredContent?.cacheClearedKey).toBe(`org:${state.sharedOrgId}:settings`);

    const getEntSettings = await mcpPost(
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "get_company_settings", arguments: {} } },
      enterpriseAdmin.token,
    );
    expect(getEntSettings.data.result?.structuredContent?.currency).toBe("USD");
    expect(getEntSettings.data.result?.structuredContent?.fiscalYearStartMonth).toBe(1);

    // 7. Query missing WHERE clause still cannot cross tenants inside forTenant.
    const noWhereRows = await forTenant(
      "postgresql://stockroom_app:test@shared-neon.local:5432/neondb",
      state.sharedOrgId,
      (db) => db.query<{ org_id: string }>(`SELECT order_id, org_id FROM public.orders`),
    );
    expect(noWhereRows.rows.every((r) => r.org_id === state.sharedOrgId)).toBe(true);

    // 8. Member cannot run admin-only update_company_settings, invite_member, or remove_member -> 403 Forbidden.
    const memberSetting = await mcpPost(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "update_company_settings", arguments: { currency: "EUR" } } },
      repToken.token,
    );
    expect(memberSetting.data.result?.isError).toBe(true);
    expect(memberSetting.data.result?.content?.[0]?.text).toContain("403 Forbidden");

    // Shared admin cannot remove Enterprise admin -> requires confirmation, then "Member not found in this company."
    const crossRemoveChallenge = await mcpPost(
      { jsonrpc: "2.0", id: 1101, method: "tools/call", params: { name: "remove_member", arguments: { email: "admin@enterprise.pk" } } },
      sharedAdmin.token,
    );
    const crossRemoveToken = String(crossRemoveChallenge.data.result?.structuredContent?.confirmationToken ?? "");
    const crossRemove = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "remove_member",
          arguments: {
            email: "admin@enterprise.pk",
            confirmText: "admin@enterprise.pk",
            confirmationToken: crossRemoveToken,
          },
        },
      },
      sharedAdmin.token,
    );
    expect(crossRemove.data.result?.isError).toBe(true);
    expect(crossRemove.data.result?.content?.[0]?.text).toBe("Member not found in this company.");

    // 8b. Semantic search isolation: Shared Co's policy search never sees Enterprise Co's policy passages,
    // and member role is blocked from add_policy_document with 403 Forbidden.
    const addSharedChallenge = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 10101,
        method: "tools/call",
        params: {
          name: "add_policy_document",
          arguments: {
            documentId: "discounts.md",
            title: "Shared Discounts",
            content: "1. Shared welcome discount limit is 12% on first order.",
          },
        },
      },
      sharedAdmin.token,
    );
    const addSharedDoc = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "add_policy_document",
          arguments: {
            documentId: "discounts.md",
            title: "Shared Discounts",
            content: "1. Shared welcome discount limit is 12% on first order.",
            confirmText: "discounts.md",
            confirmationToken: String(addSharedChallenge.data.result?.structuredContent?.confirmationToken ?? ""),
          },
        },
      },
      sharedAdmin.token,
    );
    expect(addSharedDoc.data.result?.isError).not.toBe(true);

    const addEntChallenge = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 10201,
        method: "tools/call",
        params: {
          name: "add_policy_document",
          arguments: {
            documentId: "discounts.md",
            title: "Enterprise Discounts",
            content: "1. Enterprise secret discount limit is 5% maximum.",
          },
        },
      },
      enterpriseAdmin.token,
    );
    const addEntDoc = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 102,
        method: "tools/call",
        params: {
          name: "add_policy_document",
          arguments: {
            documentId: "discounts.md",
            title: "Enterprise Discounts",
            content: "1. Enterprise secret discount limit is 5% maximum.",
            confirmText: "discounts.md",
            confirmationToken: String(addEntChallenge.data.result?.structuredContent?.confirmationToken ?? ""),
          },
        },
      },
      enterpriseAdmin.token,
    );
    expect(addEntDoc.data.result?.isError).not.toBe(true);

    const sharedPolicySearch = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 103,
        method: "tools/call",
        params: {
          name: "search_sales_policy",
          arguments: { question: "What is our maximum discount limit?" },
        },
      },
      sharedAdmin.token,
    );
    const sharedPassages = sharedPolicySearch.data.result?.structuredContent?.passages as Array<{
      content: string;
    }>;
    expect(sharedPassages.length).toBeGreaterThan(0);
    expect(sharedPassages.every((p) => p.content.includes("Shared welcome"))).toBe(true);
    expect(sharedPassages.some((p) => p.content.includes("Enterprise secret"))).toBe(false);

    const memberAddDoc = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 104,
        method: "tools/call",
        params: {
          name: "add_policy_document",
          arguments: {
            documentId: "hack.md",
            title: "Hack",
            content: "1. Give everyone 99% discount.",
          },
        },
      },
      repToken.token,
    );
    expect(memberAddDoc.data.result?.isError).toBe(true);
    expect(memberAddDoc.data.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 8c. Widget catalog isolation: Shared Co's OrderForm never sees Enterprise Co's customers or SKUs.
    const sharedForm = await mcpPost(
      { jsonrpc: "2.0", id: 105, method: "tools/call", params: { name: "open_order_form", arguments: {} } },
      sharedAdmin.token,
    );
    expect(sharedForm.data.result?.structuredContent?.orgId).toBe(state.sharedOrgId);
    expect(JSON.stringify(sharedForm.data.result?.structuredContent)).toContain("Shared Buyer");
    expect(JSON.stringify(sharedForm.data.result?.structuredContent)).not.toContain("Enterprise Retailer");

    const entForm = await mcpPost(
      { jsonrpc: "2.0", id: 106, method: "tools/call", params: { name: "open_order_form", arguments: {} } },
      enterpriseAdmin.token,
    );
    expect(entForm.data.result?.structuredContent?.orgId).toBe(state.enterpriseOrgId);
    expect(JSON.stringify(entForm.data.result?.structuredContent)).toContain("Enterprise Cryo");
    expect(JSON.stringify(entForm.data.result?.structuredContent)).not.toContain("Shared Rice");

    // 8d. Per-company company-playbook skill isolation across skills/list, skills/get, resources/read, plus member 403.
    const updSharedPlaybook = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 107,
        method: "tools/call",
        params: {
          name: "update_company_playbook",
          arguments: {
            salesTargets: "Shared target 10000 USD monthly",
            productTerms: "Shared Net-7 wholesale",
            signOffSteps: "Shared Director sign-off",
          },
        },
      },
      sharedAdmin.token,
    );
    expect(updSharedPlaybook.data.result?.isError).not.toBe(true);

    const updEntPlaybook = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 108,
        method: "tools/call",
        params: {
          name: "update_company_playbook",
          arguments: {
            salesTargets: "Enterprise secret target 99000 USD",
            productTerms: "Enterprise Cryo Net-30",
            signOffSteps: "Enterprise VP sign-off",
          },
        },
      },
      enterpriseAdmin.token,
    );
    expect(updEntPlaybook.data.result?.isError).not.toBe(true);

    const sharedSkillsList = await mcpPost(
      { jsonrpc: "2.0", id: 109, method: "skills/list", params: {} },
      sharedAdmin.token,
    );
    expect(JSON.stringify(sharedSkillsList.data.result?.skills)).toContain("Shared Co");
    expect(JSON.stringify(sharedSkillsList.data.result?.skills)).not.toContain("Enterprise");

    const sharedPlaybookGet = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 110,
        method: "skills/get",
        params: { uri: "skill://company-playbook/SKILL.md" },
      },
      sharedAdmin.token,
    );
    expect(sharedPlaybookGet.data.result?.skill?.frontmatter.metadata?.company_id).toBe(
      state.sharedOrgId,
    );

    const entPlaybookRead = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 111,
        method: "resources/read",
        params: { uri: "skill://company-playbook/SKILL.md" },
      },
      enterpriseAdmin.token,
    );
    const entPlaybookText = entPlaybookRead.data.result?.contents?.[0]?.text ?? "";
    expect(entPlaybookText).toContain("Enterprise secret target 99000 USD");
    expect(entPlaybookText).not.toContain("Shared target 10000 USD");

    const memberPlaybookBlocked = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 112,
        method: "tools/call",
        params: {
          name: "update_company_playbook",
          arguments: { salesTargets: "Member hijack target" },
        },
      },
      repToken.token,
    );
    expect(memberPlaybookBlocked.data.result?.isError).toBe(true);
    expect(memberPlaybookBlocked.data.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 8e. Durable Object isolation: identical userId in two different companies never shares a UserState DO.
    const sameUserId = "usr_shared_identity";
    const objNameShared = getUserStateObjectName({
      orgId: state.sharedOrgId,
      userId: sameUserId,
    });
    const objNameEnt = getUserStateObjectName({
      orgId: state.enterpriseOrgId,
      userId: sameUserId,
    });
    expect(objNameShared).toBe(`org:${state.sharedOrgId}:user:${sameUserId}`);
    expect(objNameEnt).toBe(`org:${state.enterpriseOrgId}:user:${sameUserId}`);
    expect(objNameShared).not.toBe(objNameEnt);

    const doShared = getUserStateStub(env.USER_STATE, {
      orgId: state.sharedOrgId,
      userId: sameUserId,
    });
    const doEnt = getUserStateStub(env.USER_STATE, {
      orgId: state.enterpriseOrgId,
      userId: sameUserId,
    });

    await doShared.addToDraft({
      orgId: state.sharedOrgId,
      userId: sameUserId,
      customerId: "cust_shared_1",
      items: [{ productId: "prod_shared_1", quantity: 4 }],
    });
    expect(await doEnt.getDraft()).toBeNull();

    // Exhausting write rate limit in Company A does not throttle same userId in Company B.
    for (let i = 0; i < 20; i++) {
      await doShared.checkAndConsumeWriteRateLimit();
    }
    const blockedInA = await doShared.checkAndConsumeWriteRateLimit();
    const allowedInB = await doEnt.checkAndConsumeWriteRateLimit();
    expect(blockedInA.allowed).toBe(false);
    expect(allowedInB.allowed).toBe(true);

    // Draft orders added over /mcp by sharedAdmin are invisible to enterpriseAdmin.
    const sharedDraftAdd = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 113,
        method: "tools/call",
        params: {
          name: "add_to_draft",
          arguments: {
            customerId: "cust_shared_1",
            items: [{ productId: "prod_shared_1", quantity: 2 }],
          },
        },
      },
      sharedAdmin.token,
    );
    expect(sharedDraftAdd.data.result?.isError).not.toBe(true);

    const entDraftView = await mcpPost(
      { jsonrpc: "2.0", id: 114, method: "tools/call", params: { name: "view_draft", arguments: {} } },
      enterpriseAdmin.token,
    );
    expect(entDraftView.data.result?.structuredContent?.empty).toBe(true);

    // 8f. Cross-company import isolation, forged envelope rejection, and runtime D1 check mid-import.
    const capturedQueueMsgs: Array<MessageSendRequest<unknown>> = [];
    const sendBatchSpy = vi
      .spyOn(env.ORDER_IMPORTS_QUEUE, "sendBatch")
      .mockImplementation(async (messages) => {
        capturedQueueMsgs.push(...messages);
        return {} as unknown as QueueSendBatchResponse;
      });

    try {
      const sharedImportRes = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 115,
          method: "tools/call",
          params: {
            name: "bulk_import_orders",
            arguments: {
              csv: "customerId,orderDate,status,productId,quantity\ncust_shared_1,2026-12-01,paid,prod_shared_1,2",
            },
          },
        },
        sharedAdmin.token,
      );
      expect(sharedImportRes.data.result?.isError).not.toBe(true);
      const sharedImportId = String(sharedImportRes.data.result?.structuredContent?.importId ?? "");
      expect(sharedImportId).toMatch(/^imp_/);

      // Company B cannot inspect Company A's import.
      const entStatusCheck = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 116,
          method: "tools/call",
          params: { name: "get_import_status", arguments: { importId: sharedImportId } },
        },
        enterpriseAdmin.token,
      );
      expect(entStatusCheck.data.result?.isError).toBe(true);
      expect(entStatusCheck.data.result?.content?.[0]?.text).toContain("not found");

      // Forged queue message targeting enterpriseOrgId using sharedAdmin userId writes 0 rows.
      const sharedMsgBody = capturedQueueMsgs[0]!.body as {
        kind: "bulk_order_import_batch";
        envelope: { orgId: string; userId: string; requestId: string };
        importId: string;
        batchIndex: number;
        totalBatches: number;
        rows: Array<{ rowNum: number; rawLine: string }>;
      };
      const forgedAck = vi.fn();
      const enterpriseOrdersBeforeForge = state.enterpriseOrders.length;
      await worker.queue(
        {
          queue: "learn-mcp-step-12-order-imports",
          messages: [
            {
              id: "msg_forged",
              timestamp: new Date(),
              attempts: 1,
              body: {
                ...sharedMsgBody,
                envelope: {
                  ...sharedMsgBody.envelope,
                  orgId: state.enterpriseOrgId,
                },
                rows: [{ rowNum: 1, rawLine: "cust_ent_1,2026-12-01,paid,prod_ent_1,1" }],
              },
              ack: forgedAck,
              retry: vi.fn(),
            },
          ],
          ackAll: vi.fn(),
          retryAll: vi.fn(),
        } as unknown as MessageBatch<unknown>,
        env,
        createExecutionContext(),
      );
      expect(forgedAck).toHaveBeenCalledTimes(1);
      expect(state.enterpriseOrders.length).toBe(enterpriseOrdersBeforeForge);

      // Runtime authority check: rep queues 55 rows (2 batches), Batch 0 runs while rep is a member,
      // then sharedAdmin removes rep from D1 BEFORE Batch 1 arrives -> Batch 1 must be refused with 0 new orders!
      capturedQueueMsgs.length = 0;
      const repCsv = ["customerId,orderDate,status,productId,quantity"];
      for (let i = 1; i <= 55; i++) {
        repCsv.push(`cust_shared_1,2026-12-01,paid,prod_shared_1,1`);
      }
      const repImportRes = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 117,
          method: "tools/call",
          params: { name: "bulk_import_orders", arguments: { csv: repCsv.join("\n") } },
        },
        repToken.token,
      );
      expect(repImportRes.data.result?.isError).not.toBe(true);
      const repImportId = String(repImportRes.data.result?.structuredContent?.importId ?? "");
      expect(capturedQueueMsgs).toHaveLength(2);

      const ordersBeforeBatch0 = state.sharedOrders.length;
      const batch0Ack = vi.fn();
      await worker.queue(
        {
          queue: "learn-mcp-step-12-order-imports",
          messages: [
            {
              id: "msg_rep_0",
              timestamp: new Date(),
              attempts: 1,
              body: capturedQueueMsgs[0]!.body,
              ack: batch0Ack,
              retry: vi.fn(),
            },
          ],
          ackAll: vi.fn(),
          retryAll: vi.fn(),
        } as unknown as MessageBatch<unknown>,
        env,
        createExecutionContext(),
      );
      expect(batch0Ack).toHaveBeenCalledTimes(1);
      expect(state.sharedOrders.length).toBe(ordersBeforeBatch0 + 50);

      // 8g. Step 13 Workflow isolation & runtime authority check (demoting approver between approval and publish).
      await using wfIntrospector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
      await wfIntrospector.modifyAll(async (m) => {
        await m.disableSleeps();
      });

      const sharedStartChallenge = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 118,
          method: "tools/call",
          params: { name: "start_sales_report", arguments: { fiscalYear: 2026 } },
        },
        sharedAdmin.token,
      );
      const sharedStartRes = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 1180,
          method: "tools/call",
          params: {
            name: "start_sales_report",
            arguments: {
              fiscalYear: 2026,
              confirmText: "FY2026-12M",
              confirmationToken: String(sharedStartChallenge.data.result?.structuredContent?.confirmationToken ?? ""),
            },
          },
        },
        sharedAdmin.token,
      );
      expect(sharedStartRes.data.result?.isError).not.toBe(true);
      const sharedReportId = String(sharedStartRes.data.result?.structuredContent?.reportId ?? "");
      expect(sharedReportId).toMatch(/^rpt_/);

      const wfInstances = await wfIntrospector.get();
      const sharedWfInstance = wfInstances[wfInstances.length - 1]!;
      expect(sharedWfInstance).toBeDefined();
      await sharedWfInstance.waitForStepResult({ name: "compute-and-save-draft-report" });
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Enterprise admin cannot inspect or approve Shared Company's Workflow report.
      const crossReportStatus = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 119,
          method: "tools/call",
          params: { name: "get_report_status", arguments: { reportId: sharedReportId } },
        },
        enterpriseAdmin.token,
      );
      expect(crossReportStatus.data.result?.isError).toBe(true);
      expect(crossReportStatus.data.result?.content?.[0]?.text).toContain("not found");

      const crossReportApprove = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 120,
          method: "tools/call",
          params: { name: "approve_report", arguments: { reportId: sharedReportId, approved: true } },
        },
        enterpriseAdmin.token,
      );
      expect(crossReportApprove.data.result?.isError).toBe(true);
      expect(crossReportApprove.data.result?.content?.[0]?.text).toContain("not found");

      // Member role cannot approve a report (403 Forbidden).
      const memberApproveDenied = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 121,
          method: "tools/call",
          params: { name: "approve_report", arguments: { reportId: sharedReportId, approved: true } },
        },
        repToken.token,
      );
      expect(memberApproveDenied.data.result?.isError).toBe(true);
      expect(memberApproveDenied.data.result?.content?.[0]?.text).toContain("403 Forbidden");

      // Simulate approver demotion to 'member' in D1 right before publish step runs -> report MUST be refused!
      const repMemberRow = await env.DB.prepare(
        `SELECT m.userId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? AND m.organizationId = ? LIMIT 1`,
      )
        .bind("rep@shared.pk", state.sharedOrgId)
        .first<{ userId: string }>();
      const repUserId = repMemberRow!.userId;

      await env.DB.prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`)
        .bind(state.sharedOrgId, repUserId)
        .run();

      const liveHandle = await env.SALES_REPORT_WORKFLOW.get(sharedReportId);
      await liveHandle.sendEvent({
        type: "report-approval",
        payload: {
          approved: true,
          approverUserId: repUserId,
          approverEmail: "rep@shared.pk",
        },
      });
      await sharedWfInstance.waitForStatus("complete");

      const refusedStatusRes = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 122,
          method: "tools/call",
          params: { name: "get_report_status", arguments: { reportId: sharedReportId } },
        },
        sharedAdmin.token,
      );
      expect(refusedStatusRes.data.result?.structuredContent).toMatchObject({
        reportId: sharedReportId,
        status: "refused",
        publishedAt: null,
      });
      expect(String(refusedStatusRes.data.result?.structuredContent?.refusedReason ?? "")).toContain(
        "no longer admin or owner",
      );

      // 8b. Step 14: MCP Tasks cross-tenant + cross-user ownership checks, plus D1 removal during input_required.
      const taskMeta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "tenancy-task-client", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": {
          extensions: { "io.modelcontextprotocol/tasks": {} },
        },
      };
      const postTask = (
        id: number,
        method: "tools/call" | "tasks/get" | "tasks/update" | "tasks/cancel",
        params: Record<string, unknown>,
        token: string,
        mcpName: string,
      ) =>
        mcpPost(
          {
            jsonrpc: "2.0",
            id,
            method,
            params: { ...params, _meta: taskMeta },
          },
          token,
          {
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": method,
            "Mcp-Name": mcpName,
          },
        );

      const adminTaskRes = await postTask(
        123,
        "tools/call",
        { name: "generate_sales_report", arguments: { fiscalYear: 2026, months: 24 } },
        sharedAdmin.token,
        "generate_sales_report",
      );
      expect(adminTaskRes.data.result?.resultType).toBe("task");
      const adminTaskId = String(adminTaskRes.data.result?.taskId ?? "");
      const adminInstList = await wfIntrospector.get();
      const adminTaskInst = adminInstList[adminInstList.length - 1]!;
      await adminTaskInst.waitForStepResult({ name: "request-large-report-confirmation" });
      await new Promise((r) => setTimeout(r, 100));

      // Cross-company caller cannot read, update, or cancel Shared Admin's task.
      const crossTaskGet = await postTask(
        124,
        "tasks/get",
        { taskId: adminTaskId },
        enterpriseAdmin.token,
        adminTaskId,
      );
      expect(crossTaskGet.data.error?.message).toContain("Task not found");

      const crossTaskCancel = await postTask(
        125,
        "tasks/cancel",
        { taskId: adminTaskId },
        enterpriseAdmin.token,
        adminTaskId,
      );
      expect(crossTaskCancel.data.error?.message).toContain("Task not found");

      const crossTaskUpdate = await postTask(
        126,
        "tasks/update",
        {
          taskId: adminTaskId,
          inputResponses: {
            confirm_large_report: { action: "accept", content: { confirm: true } },
          },
        },
        enterpriseAdmin.token,
        adminTaskId,
      );
      expect(crossTaskUpdate.data.error?.message).toContain("Task not found");

      // Same-company peer (rep@shared.pk) also cannot inspect or cancel admin's taskId.
      const peerTaskGet = await postTask(127, "tasks/get", { taskId: adminTaskId }, repToken.token, adminTaskId);
      expect(peerTaskGet.data.error?.message).toContain("Task not found");

      // Cleanly cancel admin's task.
      const adminCancelRes = await postTask(
        128,
        "tasks/cancel",
        { taskId: adminTaskId },
        sharedAdmin.token,
        adminTaskId,
      );
      expect(adminCancelRes.data.error).toBeUndefined();
      await adminTaskInst.waitForStatus("terminated");

      // Now rep@shared.pk starts a 24-month task that enters input_required.
      const repTaskRes = await postTask(
        129,
        "tools/call",
        { name: "generate_sales_report", arguments: { fiscalYear: 2026, months: 24 } },
        repToken.token,
        "generate_sales_report",
      );
      const repTaskId = String(repTaskRes.data.result?.taskId ?? "");
      const repInstList = await wfIntrospector.get();
      const repTaskInst = repInstList[repInstList.length - 1]!;
      await repTaskInst.waitForStepResult({ name: "request-large-report-confirmation" });
      await new Promise((r) => setTimeout(r, 100));

      // 9. Remove rep@shared.pk mid-import AND while waiting in input_required -> Batch 1 AND task resume are both refused/cancelled!
      const remChallenge = await mcpPost(
        { jsonrpc: "2.0", id: 1201, method: "tools/call", params: { name: "remove_member", arguments: { email: "rep@shared.pk" } } },
        sharedAdmin.token,
      );
      const remRes = await mcpPost(
        {
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: {
            name: "remove_member",
            arguments: {
              email: "rep@shared.pk",
              confirmText: "rep@shared.pk",
              confirmationToken: String(remChallenge.data.result?.structuredContent?.confirmationToken ?? ""),
            },
          },
        },
        sharedAdmin.token,
      );
      expect(remRes.data.result?.isError).not.toBe(true);

      // Deliver confirm event to rep's waiting workflow after D1 membership was removed -> Workflow MUST cancel instead of running!
      const repTaskHandle = await env.SALES_REPORT_WORKFLOW.get(repTaskId);
      await repTaskHandle.sendEvent({
        type: "large-report-confirm",
        payload: { confirmed: true, responderUserId: repUserId },
      });
      await repTaskInst.waitForStatus("complete");
      const repTaskRec = state.salesReportsByKey.get(`${state.sharedOrgId}:${repTaskId}`);
      expect(repTaskRec?.status).toBe("cancelled");
      expect(repTaskRec?.refused_reason).toContain("Authorization revoked while waiting for input");

      const batch1Ack = vi.fn();
      await worker.queue(
        {
          queue: "learn-mcp-step-12-order-imports",
          messages: [
            {
              id: "msg_rep_1",
              timestamp: new Date(),
              attempts: 1,
              body: capturedQueueMsgs[1]!.body,
              ack: batch1Ack,
              retry: vi.fn(),
            },
          ],
          ackAll: vi.fn(),
          retryAll: vi.fn(),
        } as unknown as MessageBatch<unknown>,
        env,
        createExecutionContext(),
      );
      expect(batch1Ack).toHaveBeenCalledTimes(1);
      expect(state.sharedOrders.length).toBe(ordersBeforeBatch0 + 50);
      const repImportRecord = state.orderImportsByKey.get(`${state.sharedOrgId}:${repImportId}`);
      expect(repImportRecord?.status).toBe("refused");
      expect(repImportRecord?.refused_reason).toContain("Authorization revoked");

      const afterRemoval = await mcpPost(
        { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "list_orders", arguments: {} } },
        repToken.token,
      );
      expect(afterRemoval.status).toBe(403);

      // 10. Step 15 Events cross-company isolation, emitter demotion & removal, and subscriber removal.
      const eventsQueueSpy = vi
        .spyOn(env.EVENTS_QUEUE, "send")
        .mockImplementation(async () => ({}) as never);
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url === "https://hooks.example.com/shared-sub" || url === "https://hooks.example.com/demote-sub") {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as { type?: string; challenge?: string };
            if (parsed.type === "verification") {
              return new Response(JSON.stringify({ challenge: parsed.challenge }), { status: 200 });
            }
            return new Response(JSON.stringify({ ok: true, type: parsed.type }), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        });

      try {
        // Shared admin emits an order.created event into event_outbox.
        const sharedOrdRes = await mcpPost(
          {
            jsonrpc: "2.0",
            id: 140,
            method: "tools/call",
            params: {
              name: "create_order",
              arguments: {
                customerId: "cust_shared_1",
                orderDate: "2026-12-04",
                status: "paid",
                items: [{ productId: "prod_shared_1", quantity: 1 }],
              },
            },
          },
          sharedAdmin.token,
        );
        expect(sharedOrdRes.data.result?.isError).not.toBe(true);
        const sharedEvtId = state.eventOutbox[state.eventOutbox.length - 1]!.event_id;

        // Enterprise admin CANNOT see Shared Company's events via events/poll or list_recent_events.
        const entPollCross = await mcpPost(
          {
            jsonrpc: "2.0",
            id: 141,
            method: "events/poll",
            params: {
              cursor: "0",
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientInfo": { name: "ent-client", version: "1.0.0" },
                "io.modelcontextprotocol/clientCapabilities": {
                  extensions: { "io.modelcontextprotocol/events": {} },
                },
              },
            },
          },
          enterpriseAdmin.token,
          { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "events/poll" },
        );
        expect(entPollCross.data.result?.events).toEqual([]);

        const entListCross = await mcpPost(
          {
            jsonrpc: "2.0",
            id: 142,
            method: "tools/call",
            params: { name: "list_recent_events", arguments: { limit: 20 } },
          },
          enterpriseAdmin.token,
        );
        expect(entListCross.data.result?.structuredContent?.events).toEqual([]);

        // Shared admin subscribes webhook, then another admin demotes Shared Admin -> 'member' or removes a queued emitter:
        // Test A: Demoted emitter (emitterRole='admin' -> DB role='member') refuses queued event delivery!
        const adminLookup = await env.DB.prepare(
          `SELECT m.userId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? AND m.organizationId = ? LIMIT 1`,
        )
          .bind("admin@shared.pk", state.sharedOrgId)
          .first<{ userId: string }>();
        const sharedAdminId = adminLookup!.userId;

        await env.DB.prepare(`UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?`)
          .bind(state.sharedOrgId, sharedAdminId)
          .run();

        const deliveredBodies: Array<Record<string, unknown>> = [];
        await handleEventsQueueBatch(
          {
            queue: "learn-mcp-step-19-events",
            messages: [
              {
                id: "msg_demoted_emitter",
                timestamp: new Date(),
                attempts: 1,
                body: {
                  kind: "publish_outbox_events",
                  envelope: {
                    orgId: state.sharedOrgId,
                    userId: sharedAdminId,
                    requestId: "req_demoted",
                    emitterRole: "admin",
                  },
                  eventIds: [sharedEvtId],
                },
                ack: vi.fn(),
                retry: vi.fn(),
              },
            ],
            ackAll: vi.fn(),
            retryAll: vi.fn(),
          } as unknown as MessageBatch<unknown>,
          {
            db: env.DB,
            kv: env.TENANT_KV,
            userState: env.USER_STATE,
            routerEnv: env as never,
            fetcher: async (_url, init) => {
              deliveredBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            },
          },
        );
        expect(deliveredBodies).toHaveLength(0);
        const demotedRec = state.eventOutbox.find((e) => e.event_id === sharedEvtId);
        expect(demotedRec?.last_error).toContain("Authorization downgraded");

        // Restore admin@shared.pk role='owner', subscribe webhook as repUserId, remove repUserId -> subscriber receives 'terminated' not domain event.
        await env.DB.prepare(`UPDATE member SET role = 'owner' WHERE organizationId = ? AND userId = ?`)
          .bind(state.sharedOrgId, sharedAdminId)
          .run();

        const removedSubStub = getUserStateStub(env.USER_STATE, {
          orgId: state.sharedOrgId,
          userId: repUserId,
        });
        await removedSubStub.upsertEventSubscription({
          id: "sub_removed_rep",
          orgId: state.sharedOrgId,
          userId: repUserId,
          eventName: "order.created",
          canonicalArgs: "{}",
          deliveryUrl: "https://hooks.example.com/shared-sub",
          secret: "whsec_removed_user_secret_123456",
          createdAt: new Date().toISOString(),
          refreshBefore: new Date(Date.now() + 3600_000).toISOString(),
          ttlMs: 3600_000,
          lastCursor: "0",
          active: true,
          lastDeliveryAt: null,
          lastError: null,
        });
        await env.TENANT_KV.put(
          tenantKey({ orgId: state.sharedOrgId }, "event_subscribers"),
          JSON.stringify([repUserId]),
        );

        const postRemovalDeliveries: Array<Record<string, unknown>> = [];
        await handleEventsQueueBatch(
          {
            queue: "learn-mcp-step-19-events",
            messages: [
              {
                id: "msg_removed_sub",
                timestamp: new Date(),
                attempts: 1,
                body: {
                  kind: "publish_outbox_events",
                  envelope: {
                    orgId: state.sharedOrgId,
                    userId: sharedAdminId,
                    requestId: "req_active_owner",
                    emitterRole: "owner",
                  },
                  eventIds: [sharedEvtId],
                },
                ack: vi.fn(),
                retry: vi.fn(),
              },
            ],
            ackAll: vi.fn(),
            retryAll: vi.fn(),
          } as unknown as MessageBatch<unknown>,
          {
            db: env.DB,
            kv: env.TENANT_KV,
            userState: env.USER_STATE,
            routerEnv: env as never,
            fetcher: async (_url, init) => {
              postRemovalDeliveries.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            },
          },
        );
        // Removed subscriber MUST receive only 'terminated', NEVER the order.created event!
        expect(postRemovalDeliveries).toHaveLength(1);
        expect(postRemovalDeliveries[0]).toMatchObject({ type: "terminated" });
        expect(await removedSubStub.listEventSubscriptions()).toEqual([]);

        // Test B: Removed emitter refuses queued event delivery entirely!
        await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
          .bind(state.sharedOrgId, sharedAdminId)
          .run();
        const removedEmitterDeliveries: Array<Record<string, unknown>> = [];
        await handleEventsQueueBatch(
          {
            queue: "learn-mcp-step-19-events",
            messages: [
              {
                id: "msg_removed_emitter",
                timestamp: new Date(),
                attempts: 1,
                body: {
                  kind: "publish_outbox_events",
                  envelope: {
                    orgId: state.sharedOrgId,
                    userId: sharedAdminId,
                    requestId: "req_removed_emitter",
                    emitterRole: "owner",
                  },
                  eventIds: [sharedEvtId],
                },
                ack: vi.fn(),
                retry: vi.fn(),
              },
            ],
            ackAll: vi.fn(),
            retryAll: vi.fn(),
          } as unknown as MessageBatch<unknown>,
          {
            db: env.DB,
            kv: env.TENANT_KV,
            userState: env.USER_STATE,
            routerEnv: env as never,
            fetcher: async (_url, init) => {
              removedEmitterDeliveries.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
              return new Response("ok", { status: 200 });
            },
          },
        );
        expect(removedEmitterDeliveries).toHaveLength(0);
        expect(demotedRec?.last_error).toContain("Authorization revoked");
      } finally {
        eventsQueueSpy.mockRestore();
        fetchSpy.mockRestore();
      }
    } finally {
      sendBatchSpy.mockRestore();
    }
  }, 30_000);
});
