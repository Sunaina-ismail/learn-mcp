import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import {
  createMcpHandler,
  McpServer,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import { listAuditLogsForTenant, recordAuditEvent, type AuditOutcome } from "./audit";
import { createAuth } from "./auth";
import {
  CurrencySchema,
  getCompanySettings,
  inviteCompanyMember,
  isManagerOrOwner,
  listMyCompanies,
  removeCompanyMember,
  updateCompanySettings,
} from "./company";
import { createConfirmationCodec, enforceDestructiveConfirmation } from "./confirmation";
import {
  INVENTORY_DASHBOARD_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "./generated/widgets";
import {
  BulkImportInventoryInputSchema,
  enqueueBulkInventoryImport,
  GetImportStatusInputSchema,
  getInventoryImportStatus,
  ImportQueueMessageSchema,
  processInventoryImportBatchMessage,
} from "./imports";
import {
  createProduct,
  createPurchaseOrder,
  createSupplier,
  decidePurchaseOrder,
  ensureCompanyStarterInventory,
  getInventoryDashboard,
  getPurchaseOrder,
  listPurchaseOrders,
  listStock,
  listSuppliers,
  openReorderFormData,
  receivePoDelivery,
  recordStockMovement,
} from "./inventory";
import { renderConsentPage, renderLoginPage } from "./pages";
import { addSupplierPolicyDoc, searchSupplierPolicy } from "./retrieval";
import { routeForTenant, type TenantRouterEnv } from "./router";
import { redactSecrets, UNTRUSTED_DATA_RULE, validateVerifiedJwtClaims } from "./security";
import { emitToolMetric, withSpan } from "./telemetry";
import { requireTenantContext, resolveTenantContext, type TenantContext } from "./tenant";
import { formatRateLimitError, getUserStateStub, UserState } from "./user-state";
import {
  PO_DECISION_EVENT_TYPE,
  PO_DELIVERY_EVENT_TYPE,
  type PoWorkflowParams,
  PurchaseOrderApprovalWorkflow,
} from "./workflows";

export { PurchaseOrderApprovalWorkflow, UserState };

const STOCK_TABLE_URI = "ui://stockroom/stock-table.html";
const REORDER_FORM_URI = "ui://stockroom/reorder-form.html";
const PO_CARD_URI = "ui://stockroom/po-card.html";
const INVENTORY_DASHBOARD_URI = "ui://stockroom/dashboard.html";

const confirmationFields = {
  confirmText: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Two-call fallback confirmation phrase shown in the previous confirmation prompt."),
  confirmationToken: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .optional()
    .describe("Two-call fallback HMAC-sealed confirmationToken returned by the previous prompt."),
};

function requireScopes(
  ctx: { http?: { authInfo?: { scopes?: string[] } } },
  needed: string[],
): void {
  const granted = ctx.http?.authInfo?.scopes;
  if (!Array.isArray(granted)) return;
  const missing = needed.filter((s) => !granted.includes(s));
  if (missing.length > 0) {
    throw new Error(`403 Forbidden: Token is missing required scope(s): ${missing.join(", ")}.`);
  }
}

function getConfirmationSecret(): string {
  const s = env.CONFIRMATION_SECRET?.trim() ?? "";
  if (!s) {
    throw new Error("Server configuration error: CONFIRMATION_SECRET is not set.");
  }
  return s;
}

function routerEnvFromBindings(): TenantRouterEnv {
  return env as unknown as TenantRouterEnv;
}

function makeToolResult(text: string, structuredContent?: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text }],
    ...(structuredContent ? { structuredContent } : {}),
  };
}

function makeRecoverableError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function classifyErrorReasonCode(error: unknown): string {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (msg.includes("403") || msg.includes("forbidden")) return "forbidden";
  if (msg.includes("429") || msg.includes("rate limit")) return "rate_limit_exceeded";
  if (msg.includes("not found")) return "not_found";
  return "internal_error";
}

async function emitToolTelemetryAndAudit(params: {
  tenant: TenantContext;
  tool: string;
  outcome: AuditOutcome;
  reasonCode: string;
  startedAt: number;
}): Promise<void> {
  const durationMs = Math.max(0, Date.now() - params.startedAt);
  emitToolMetric({
    tool: params.tool,
    orgId: params.tenant.orgId,
    outcome: params.outcome,
    durationMs,
    ...(params.outcome === "error" || params.outcome === "denied" ? { errorType: params.reasonCode } : {}),
  });
  await recordAuditEvent(
    {
      actor: {
        orgId: params.tenant.orgId,
        actorId: params.tenant.userId,
        actorType: "user",
        role: params.tenant.role,
        requestId: params.tenant.requestId,
        tier: params.tenant.tier,
      },
      tool: params.tool,
      outcome: params.outcome,
      reasonCode: params.reasonCode,
      durationMs,
    },
    routerEnvFromBindings(),
  );
}

async function checkReadLimit(tenant: TenantContext, toolName: string): Promise<CallToolResult | null> {
  const stub = getUserStateStub(env.USER_STATE, tenant);
  const res = await stub.checkAndConsumeReadRateLimit();
  return res.allowed ? null : makeRecoverableError(formatRateLimitError(toolName, res));
}

async function checkWriteLimit(tenant: TenantContext, toolName: string): Promise<CallToolResult | null> {
  const stub = getUserStateStub(env.USER_STATE, tenant);
  const res = await stub.checkAndConsumeWriteRateLimit();
  return res.allowed ? null : makeRecoverableError(formatRateLimitError(toolName, res));
}

async function checkEmbedLimit(tenant: TenantContext, toolName: string): Promise<CallToolResult | null> {
  const stub = getUserStateStub(env.USER_STATE, tenant);
  const res = await stub.checkAndConsumeEmbeddingRateLimit();
  return res.allowed ? null : makeRecoverableError(formatRateLimitError(toolName, res));
}

function registerWidgetResource(server: McpServer, uri: string, name: string, description: string, html: string): void {
  registerAppResource(
    server,
    name,
    uri,
    { description, mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
        },
      ],
    }),
  );
}

function createServer(): McpServer {
  const confirmationCodec = createConfirmationCodec(getConfirmationSecret());

  const server = new McpServer(
    {
      name: "Stockroom Inventory MCP",
      version: "1.0.0",
    },
    {
      instructions: [
        "Stockroom Inventory manages tenant-isolated products, immutable stock movements, suppliers, purchase orders, supplier policies, and bulk CSV imports.",
        UNTRUSTED_DATA_RULE,
        "Widget choice by intent: call get_inventory_dashboard for executive KPIs/valuation, list_stock for SKU stock tables & low-stock items, open_reorder_form to prepare a new purchase order interactively, and get_purchase_order/create_purchase_order for PO line items and approvals.",
      ].join("\n"),
      requestState: {
        verify: async (state, ctx) => confirmationCodec.verify(state, ctx),
      },
    },
  );

  registerWidgetResource(server, STOCK_TABLE_URI, "StockTable", "Interactive table of live SKU stock levels, reorder alerts, and quick movements.", STOCK_TABLE_HTML);
  registerWidgetResource(server, REORDER_FORM_URI, "ReorderForm", "Interactive Purchase Order builder pre-populated with suppliers and low-stock SKUs.", REORDER_FORM_HTML);
  registerWidgetResource(server, PO_CARD_URI, "PurchaseOrderCard", "Purchase order breakdown card showing status, line items, and delivery receipt.", PO_CARD_HTML);
  registerWidgetResource(server, INVENTORY_DASHBOARD_URI, "InventoryDashboard", "Executive Inventory KPI dashboard showing valuation, alerts, top suppliers, and async imports.", INVENTORY_DASHBOARD_HTML);

  function wrapTool<TArgs, TResult extends CallToolResult>(
    toolName: string,
    handler: (args: TArgs, tenant: TenantContext, ctx: Parameters<Parameters<typeof server.registerTool>[2]>[1]) => Promise<TResult>,
  ) {
    return async (args: TArgs, ctx: Parameters<Parameters<typeof server.registerTool>[2]>[1]) => {
      const tenant = requireTenantContext(ctx);
      const startedAt = Date.now();
      return withSpan(`tool.${toolName}`, { traceId: tenant.requestId, orgId: tenant.orgId }, async () => {
        try {
          const result = await handler(args, tenant, ctx);
          await emitToolTelemetryAndAudit({
            tenant,
            tool: toolName,
            outcome: result.isError ? "denied" : "allowed",
            reasonCode: result.isError ? "tool_rejected" : "ok",
            startedAt,
          });
          return result;
        } catch (err) {
          const code = classifyErrorReasonCode(err);
          await emitToolTelemetryAndAudit({
            tenant,
            tool: toolName,
            outcome: code === "forbidden" ? "denied" : "error",
            reasonCode: code,
            startedAt,
          });
          return makeRecoverableError(redactSecrets(err instanceof Error ? err.message : String(err)));
        }
      });
    };
  }

  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description: "List companies the caller belongs to and show the currently active company and role.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("list_my_companies", async (_args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "list_my_companies");
      if (limited) return limited;
      const out = await listMyCompanies(env.DB, tenant);
      return makeToolResult(JSON.stringify(out, null, 2), { ...out });
    }),
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description: "Read the connected company's currency, fiscal year start month, and PO manager approval threshold.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("get_company_settings", async (_args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "get_company_settings");
      if (limited) return limited;
      const out = await getCompanySettings(routerEnvFromBindings(), tenant);
      return makeToolResult(JSON.stringify(out, null, 2), { ...out });
    }),
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description: "Manager/owner only: update currency, fiscalYearStartMonth, or poApprovalThresholdUsd.",
      inputSchema: z.object({
        currency: CurrencySchema.optional(),
        fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
        poApprovalThresholdUsd: z.number().min(0).max(1_000_000).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("update_company_settings", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "update_company_settings");
      if (limited) return limited;
      const res = await updateCompanySettings(routerEnvFromBindings(), tenant, args as {
        currency?: z.infer<typeof CurrencySchema>;
        fiscalYearStartMonth?: number;
        poApprovalThresholdUsd?: number;
      });
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List Suppliers",
      description: "List active and historical suppliers for the signed-in company, including lead times and payment terms.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("list_suppliers", async (_args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "list_suppliers");
      if (limited) return limited;
      const res = await listSuppliers(routerEnvFromBindings(), tenant);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "create_supplier",
    {
      title: "Create Supplier",
      description: "Manager/owner only: add or update a supplier record for the signed-in company.",
      inputSchema: z.object({
        supplierName: z.string().trim().min(2).max(120),
        contactName: z.string().trim().max(120).optional(),
        email: z.string().trim().max(120).optional(),
        phone: z.string().trim().max(40).optional(),
        leadTimeDays: z.number().int().min(0).max(365).optional(),
        paymentTerms: z.string().trim().max(60).optional(),
        notes: z.string().trim().max(300).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("create_supplier", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "create_supplier");
      if (limited) return limited;
      const res = await createSupplier(routerEnvFromBindings(), tenant, args as Parameters<typeof createSupplier>[2]);
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  registerAppTool(
    server,
    "list_stock",
    {
      title: "List Live Stock Levels (StockTable)",
      description:
        "Show live product catalog & stock on hand computed from the stock_movements ledger, with optional low-stock, supplier, or keyword filtering. Renders the interactive StockTable widget.",
      inputSchema: {
        lowStockOnly: z.boolean().optional().describe("Set true to show only SKUs at or below reorderPoint."),
        supplierId: z.string().trim().max(80).optional(),
        search: z.string().trim().max(100).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    wrapTool("list_stock", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "list_stock");
      if (limited) return limited;
      const res = await listStock(routerEnvFromBindings(), tenant, args as {
        lowStockOnly?: boolean;
        supplierId?: string;
        search?: string;
      });
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "create_product",
    {
      title: "Create SKU Product",
      description: "Manager/owner only: create a catalog SKU linked to a company supplier with optional opening stock.",
      inputSchema: z.object({
        sku: z.string().trim().min(2).max(40),
        productName: z.string().trim().min(2).max(120),
        categoryName: z.string().trim().max(60).optional(),
        unitLabel: z.string().trim().max(30).optional(),
        supplierId: z.string().trim().min(1).max(80),
        unitCostUsd: z.number().min(0).max(100_000),
        reorderPoint: z.number().int().min(0).max(100_000).optional(),
        reorderQty: z.number().int().min(1).max(100_000).optional(),
        openingQty: z.number().int().min(0).max(100_000).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("create_product", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "create_product");
      if (limited) return limited;
      const res = await createProduct(routerEnvFromBindings(), tenant, args as Parameters<typeof createProduct>[2]);
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record Stock Movement",
      description:
        "Append an immutable stock movement (receipt, sale, adjustment, return, or opening) for a SKU and compute the updated on-hand balance.",
      inputSchema: z.object({
        productId: z.string().trim().min(1).max(80),
        movementType: z.enum(["opening", "receipt", "sale", "adjustment", "return"]),
        deltaQty: z.number().int().refine((n) => n !== 0, "deltaQty cannot be zero."),
        note: z.string().trim().max(300).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("record_stock_movement", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write"]);
      const limited = await checkWriteLimit(tenant, "record_stock_movement");
      if (limited) return limited;
      const res = await recordStockMovement(routerEnvFromBindings(), tenant, args as Parameters<typeof recordStockMovement>[2]);
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  registerAppTool(
    server,
    "open_reorder_form",
    {
      title: "Open Interactive Reorder Form",
      description:
        "Open the interactive Purchase Order creation form pre-populated with company suppliers, SKUs, and suggested reorder quantities.",
      inputSchema: {
        supplierId: z.string().trim().max(80).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: REORDER_FORM_URI } },
    },
    wrapTool("open_reorder_form", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "open_reorder_form");
      if (limited) return limited;
      const typed = args as { supplierId?: string };
      const data = await openReorderFormData(routerEnvFromBindings(), tenant, typed.supplierId);
      return makeToolResult(JSON.stringify(data, null, 2), data);
    }),
  );

  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create Purchase Order",
      description:
        "Create a supplier purchase order. Totals above the company threshold enter pending_approval and start a durable Cloudflare Workflow; smaller POs auto-approve.",
      inputSchema: {
        supplierId: z.string().trim().min(1).max(80),
        notes: z.string().trim().max(400).optional(),
        items: z
          .array(
            z.object({
              productId: z.string().trim().min(1).max(80),
              quantity: z.number().int().min(1).max(10_000),
            }),
          )
          .min(1)
          .max(25),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    wrapTool("create_purchase_order", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write"]);
      const limited = await checkWriteLimit(tenant, "create_purchase_order");
      if (limited) return limited;
      const res = await createPurchaseOrder(routerEnvFromBindings(), tenant, args as Parameters<typeof createPurchaseOrder>[2]);
      if (!res.ok) return makeRecoverableError(res.error);

      if (res.requiresApproval && env.PO_APPROVAL_WORKFLOW) {
        const instance = await env.PO_APPROVAL_WORKFLOW.create({
          id: res.purchaseOrder.poId,
          params: {
            envelope: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId },
            poId: res.purchaseOrder.poId,
          } satisfies PoWorkflowParams,
        });
        res.purchaseOrder.workflowInstanceId = instance.id;
      }

      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List Purchase Orders",
      description: "List company purchase orders, optionally filtered by status.",
      inputSchema: z.object({
        status: z.enum(["pending_approval", "approved", "rejected", "received", "cancelled"]).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("list_purchase_orders", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "list_purchase_orders");
      if (limited) return limited;
      const typed = args as { status?: "pending_approval" | "approved" | "rejected" | "received" | "cancelled" };
      const res = await listPurchaseOrders(routerEnvFromBindings(), tenant, typed.status);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  registerAppTool(
    server,
    "get_purchase_order",
    {
      title: "Get Purchase Order Card",
      description: "Fetch full details and line items for one purchase order in the interactive PurchaseOrderCard widget.",
      inputSchema: {
        poId: z.string().trim().min(1).max(80),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    wrapTool("get_purchase_order", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "get_purchase_order");
      if (limited) return limited;
      const res = await getPurchaseOrder(routerEnvFromBindings(), tenant, (args as { poId: string }).poId);
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve Purchase Order",
      description: "Manager/owner only: confirm and approve a pending_approval purchase order (wakes its approval Workflow if running).",
      inputSchema: {
        poId: z.string().trim().min(1).max(80),
        ...confirmationFields,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    wrapTool("approve_purchase_order", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "approve_purchase_order");
      if (limited) return limited;
      if (!isManagerOrOwner(tenant.role)) {
        return makeRecoverableError(`403 Forbidden: Only managers or owners can approve purchase orders (your role: "${tenant.role}").`);
      }

      const typed = args as { poId: string; confirmText?: string; confirmationToken?: string };
      const existing = await getPurchaseOrder(routerEnvFromBindings(), tenant, typed.poId);
      if (!existing.ok) return makeRecoverableError(existing.error);

      const phrase = `APPROVE ${existing.purchaseOrder.poId}`;
      const gate = await enforceDestructiveConfirmation({
        server,
        ctx,
        codec: confirmationCodec,
        tenant,
        tool: "approve_purchase_order",
        canonicalArgs: { poId: existing.purchaseOrder.poId },
        expectedPhrase: phrase,
        actionSummary: `Approve PO ${existing.purchaseOrder.poId} ($${existing.purchaseOrder.totalUsd.toFixed(2)}) for ${existing.purchaseOrder.supplierName}`,
        fieldLabel: `Type ${phrase} to approve this purchase order`,
        providedToken: typed.confirmationToken,
        providedConfirmText: typed.confirmText,
      });
      if (!gate.confirmed) return gate.response as CallToolResult;

      const res = await decidePurchaseOrder(routerEnvFromBindings(), tenant, existing.purchaseOrder.poId, "approved");
      if (!res.ok) return makeRecoverableError(res.error);

      if (res.purchaseOrder.workflowInstanceId && env.PO_APPROVAL_WORKFLOW) {
        try {
          const instance = await env.PO_APPROVAL_WORKFLOW.get(res.purchaseOrder.workflowInstanceId);
          await instance.sendEvent({
            type: PO_DECISION_EVENT_TYPE,
            payload: { approved: true, actorUserId: tenant.userId },
          });
        } catch {
          // Workflow fallback: Postgres PO state is already updated.
        }
      }

      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  registerAppTool(
    server,
    "reject_purchase_order",
    {
      title: "Reject Purchase Order",
      description: "Manager/owner only: reject a pending_approval purchase order with confirmation.",
      inputSchema: {
        poId: z.string().trim().min(1).max(80),
        reason: z.string().trim().max(300).optional(),
        ...confirmationFields,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    wrapTool("reject_purchase_order", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "reject_purchase_order");
      if (limited) return limited;
      if (!isManagerOrOwner(tenant.role)) {
        return makeRecoverableError(`403 Forbidden: Only managers or owners can reject purchase orders.`);
      }

      const typed = args as { poId: string; reason?: string; confirmText?: string; confirmationToken?: string };
      const existing = await getPurchaseOrder(routerEnvFromBindings(), tenant, typed.poId);
      if (!existing.ok) return makeRecoverableError(existing.error);

      const phrase = `REJECT ${existing.purchaseOrder.poId}`;
      const gate = await enforceDestructiveConfirmation({
        server,
        ctx,
        codec: confirmationCodec,
        tenant,
        tool: "reject_purchase_order",
        canonicalArgs: { poId: existing.purchaseOrder.poId },
        expectedPhrase: phrase,
        actionSummary: `Reject PO ${existing.purchaseOrder.poId} ($${existing.purchaseOrder.totalUsd.toFixed(2)})`,
        fieldLabel: `Type ${phrase} to confirm rejection`,
        providedToken: typed.confirmationToken,
        providedConfirmText: typed.confirmText,
      });
      if (!gate.confirmed) return gate.response as CallToolResult;

      const res = await decidePurchaseOrder(routerEnvFromBindings(), tenant, existing.purchaseOrder.poId, "rejected");
      if (!res.ok) return makeRecoverableError(res.error);

      if (res.purchaseOrder.workflowInstanceId && env.PO_APPROVAL_WORKFLOW) {
        try {
          const instance = await env.PO_APPROVAL_WORKFLOW.get(res.purchaseOrder.workflowInstanceId);
          await instance.sendEvent({
            type: PO_DECISION_EVENT_TYPE,
            payload: { approved: false, actorUserId: tenant.userId, reason: typed.reason },
          });
        } catch {
          // Workflow fallback
        }
      }

      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel Purchase Order",
      description: "Manager/owner only: cancel an unreceived purchase order after confirmation.",
      inputSchema: z.object({
        poId: z.string().trim().min(1).max(80),
        ...confirmationFields,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("cancel_purchase_order", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "cancel_purchase_order");
      if (limited) return limited;
      if (!isManagerOrOwner(tenant.role)) {
        return makeRecoverableError("403 Forbidden: Only managers or owners can cancel purchase orders.");
      }

      const typed = args as { poId: string; confirmText?: string; confirmationToken?: string };
      const existing = await getPurchaseOrder(routerEnvFromBindings(), tenant, typed.poId);
      if (!existing.ok) return makeRecoverableError(existing.error);

      const phrase = `CANCEL ${existing.purchaseOrder.poId}`;
      const gate = await enforceDestructiveConfirmation({
        server,
        ctx,
        codec: confirmationCodec,
        tenant,
        tool: "cancel_purchase_order",
        canonicalArgs: { poId: existing.purchaseOrder.poId },
        expectedPhrase: phrase,
        actionSummary: `Cancel PO ${existing.purchaseOrder.poId}`,
        fieldLabel: `Type ${phrase} to confirm cancellation`,
        providedToken: typed.confirmationToken,
        providedConfirmText: typed.confirmText,
      });
      if (!gate.confirmed) return gate.response as CallToolResult;

      const res = await decidePurchaseOrder(routerEnvFromBindings(), tenant, existing.purchaseOrder.poId, "cancelled");
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  registerAppTool(
    server,
    "receive_po_delivery",
    {
      title: "Receive Purchase Order Delivery",
      description:
        "Mark an approved purchase order as received and atomically append receipt entries to stock_movements.",
      inputSchema: {
        poId: z.string().trim().min(1).max(80),
        note: z.string().trim().max(300).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    wrapTool("receive_po_delivery", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write"]);
      const limited = await checkWriteLimit(tenant, "receive_po_delivery");
      if (limited) return limited;
      const typed = args as { poId: string; note?: string };
      const res = await receivePoDelivery(routerEnvFromBindings(), tenant, typed.poId, typed.note);
      if (!res.ok) return makeRecoverableError(res.error);

      if (res.purchaseOrder.workflowInstanceId && env.PO_APPROVAL_WORKFLOW) {
        try {
          const instance = await env.PO_APPROVAL_WORKFLOW.get(res.purchaseOrder.workflowInstanceId);
          await instance.sendEvent({
            type: PO_DELIVERY_EVENT_TYPE,
            payload: { receivedByUserId: tenant.userId },
          });
        } catch {
          // Workflow fallback
        }
      }

      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  registerAppTool(
    server,
    "get_inventory_dashboard",
    {
      title: "Get Inventory KPI Dashboard",
      description:
        "Open the Executive Inventory KPI Dashboard showing total stock valuation, low-stock alerts, pending POs, top suppliers, active draft count, and recent CSV imports.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: INVENTORY_DASHBOARD_URI } },
    },
    wrapTool("get_inventory_dashboard", async (_args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "get_inventory_dashboard");
      if (limited) return limited;
      const stub = getUserStateStub(env.USER_STATE, tenant);
      const draft = await stub.getDraft();
      const res = await getInventoryDashboard(routerEnvFromBindings(), tenant, draft?.items.length ?? 0);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add Items to PO Draft",
      description: "Save or append supplier and line items to your per-user Purchase Order draft in Durable Object storage.",
      inputSchema: z.object({
        supplierId: z.string().trim().min(1).max(80).optional(),
        notes: z.string().trim().max(400).optional(),
        items: z
          .array(z.object({ productId: z.string().trim().min(1).max(80), quantity: z.number().int().min(1).max(10_000) }))
          .optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("add_to_po_draft", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write"]);
      const limited = await checkWriteLimit(tenant, "add_to_po_draft");
      if (limited) return limited;
      const stub = getUserStateStub(env.USER_STATE, tenant);
      const res = await stub.addToDraft({
        orgId: tenant.orgId,
        userId: tenant.userId,
        ...(args as { supplierId?: string; notes?: string; items?: Array<{ productId: string; quantity: number }> }),
      });
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res.draft, null, 2), res.draft as unknown as Record<string, unknown>);
    }),
  );

  server.registerTool(
    "get_po_draft",
    {
      title: "Get PO Draft",
      description: "Inspect your saved Purchase Order draft in Durable Object storage.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("get_po_draft", async (_args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "get_po_draft");
      if (limited) return limited;
      const stub = getUserStateStub(env.USER_STATE, tenant);
      const draft = await stub.getDraft();
      return makeToolResult(JSON.stringify({ draft }, null, 2), { draft });
    }),
  );

  server.registerTool(
    "submit_po_draft",
    {
      title: "Submit PO Draft",
      description: "Convert your saved Durable Object PO draft into a real purchase order in Postgres and clear the draft.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("submit_po_draft", async (_args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write"]);
      const limited = await checkWriteLimit(tenant, "submit_po_draft");
      if (limited) return limited;
      const stub = getUserStateStub(env.USER_STATE, tenant);
      const draft = await stub.getDraft();
      if (!draft || !draft.supplierId || draft.items.length === 0) {
        return makeRecoverableError("No complete PO draft found. Call add_to_po_draft with supplierId and items first.");
      }

      const res = await createPurchaseOrder(routerEnvFromBindings(), tenant, {
        supplierId: draft.supplierId,
        notes: draft.notes,
        items: draft.items,
      });
      if (!res.ok) return makeRecoverableError(res.error);

      if (res.requiresApproval && env.PO_APPROVAL_WORKFLOW) {
        const instance = await env.PO_APPROVAL_WORKFLOW.create({
          id: res.purchaseOrder.poId,
          params: {
            envelope: { orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId },
            poId: res.purchaseOrder.poId,
          } satisfies PoWorkflowParams,
        });
        res.purchaseOrder.workflowInstanceId = instance.id;
      }

      await stub.clearDraft();
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear PO Draft",
      description: "Clear your saved Purchase Order draft after explicit confirmation.",
      inputSchema: z.object(confirmationFields),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("clear_po_draft", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write"]);
      const limited = await checkWriteLimit(tenant, "clear_po_draft");
      if (limited) return limited;
      const stub = getUserStateStub(env.USER_STATE, tenant);
      const draft = await stub.getDraft();
      if (!draft) return makeToolResult("No active PO draft to clear.", { cleared: false });

      const typed = args as { confirmText?: string; confirmationToken?: string };
      const gate = await enforceDestructiveConfirmation({
        server,
        ctx,
        codec: confirmationCodec,
        tenant,
        tool: "clear_po_draft",
        canonicalArgs: { itemCount: draft.items.length },
        expectedPhrase: "CLEAR DRAFT",
        actionSummary: `Clear saved PO draft (${draft.items.length} line item(s))`,
        fieldLabel: "Type CLEAR DRAFT to erase your saved purchase order draft",
        providedToken: typed.confirmationToken,
        providedConfirmText: typed.confirmText,
      });
      if (!gate.confirmed) return gate.response as CallToolResult;

      const out = await stub.clearDraft();
      return makeToolResult(JSON.stringify(out, null, 2), { ...out });
    }),
  );

  server.registerTool(
    "bulk_import_inventory",
    {
      title: "Bulk Import Inventory CSV (Queue)",
      description:
        "Queue a supplier CSV price-list or stock-count import (`sku,productName,supplierId,unitCostUsd,reorderPoint,reorderQty,openingQty`) to INVENTORY_IMPORTS_QUEUE.",
      inputSchema: BulkImportInventoryInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("bulk_import_inventory", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write"]);
      const limited = await checkWriteLimit(tenant, "bulk_import_inventory");
      if (limited) return limited;
      const res = await enqueueBulkInventoryImport({
        queue: env.INVENTORY_IMPORTS_QUEUE,
        routerEnv: routerEnvFromBindings(),
        tenant,
        csv: (args as { csv: string }).csv,
      });
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get Bulk Import Status",
      description: "Check queued/completed status and failed row details for a bulk_import_inventory job.",
      inputSchema: GetImportStatusInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("get_import_status", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "get_import_status");
      if (limited) return limited;
      const res = await getInventoryImportStatus(routerEnvFromBindings(), tenant, (args as { importId: string }).importId);
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "search_supplier_policy",
    {
      title: "Search Supplier Policies (pgvector)",
      description:
        "Search the signed-in company's supplier return, damage claim, and delivery SLA documents by meaning using pgvector. Returns cited passages (documentId:line) or abstains.",
      inputSchema: z.object({
        query: z.string().trim().min(2).max(400),
        limit: z.number().int().min(1).max(8).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("search_supplier_policy", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkEmbedLimit(tenant, "search_supplier_policy");
      if (limited) return limited;
      const typed = args as { query: string; limit?: number };
      const res = await routeForTenant(routerEnvFromBindings(), tenant, (db) =>
        searchSupplierPolicy(
          db,
          tenant.orgId,
          tenant.orgName,
          typed.query,
          { mode: env.EMBED_MODE, ai: env.AI },
          { limit: typed.limit },
        ),
      );
      return makeToolResult(JSON.stringify(res, null, 2), res as unknown as Record<string, unknown>);
    }),
  );

  server.registerTool(
    "add_supplier_policy_doc",
    {
      title: "Add Supplier Policy Document",
      description: "Manager/owner only: add or update a supplier return/SLA policy markdown document and embed passages into pgvector after confirmation.",
      inputSchema: z.object({
        documentId: z.string().trim().min(1).max(80),
        title: z.string().trim().min(2).max(160),
        content: z.string().trim().min(10).max(16_000),
        ...confirmationFields,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("add_supplier_policy_doc", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkEmbedLimit(tenant, "add_supplier_policy_doc");
      if (limited) return limited;
      if (!isManagerOrOwner(tenant.role)) {
        return makeRecoverableError(`403 Forbidden: Only managers or owners can update supplier policy documents.`);
      }

      const typed = args as { documentId: string; title: string; content: string; confirmText?: string; confirmationToken?: string };
      const phrase = `UPSERT ${typed.documentId}`;
      const gate = await enforceDestructiveConfirmation({
        server,
        ctx,
        codec: confirmationCodec,
        tenant,
        tool: "add_supplier_policy_doc",
        canonicalArgs: { documentId: typed.documentId, title: typed.title },
        expectedPhrase: phrase,
        actionSummary: `Update supplier policy "${typed.documentId}" and re-index pgvector passages`,
        fieldLabel: `Type ${phrase} to publish this supplier policy document`,
        providedToken: typed.confirmationToken,
        providedConfirmText: typed.confirmText,
      });
      if (!gate.confirmed) return gate.response as CallToolResult;

      const res = await addSupplierPolicyDoc({
        orgId: tenant.orgId,
        orgName: tenant.orgName,
        role: tenant.role,
        documentId: typed.documentId,
        title: typed.title,
        content: typed.content,
        embedOptions: { mode: env.EMBED_MODE, ai: env.AI },
        runInTenantTx: (fn) => routeForTenant(routerEnvFromBindings(), tenant, fn),
      });
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "list_audit_logs",
    {
      title: "List Security Audit Logs",
      description: "Inspect recent append-only security and inventory tool audit events for your company.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrapTool("list_audit_logs", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:read"]);
      const limited = await checkReadLimit(tenant, "list_audit_logs");
      if (limited) return limited;
      const logs = await listAuditLogsForTenant(
        routerEnvFromBindings(),
        tenant,
        (args as { limit?: number }).limit ?? 25,
      );
      return makeToolResult(JSON.stringify({ logs }, null, 2), { logs });
    }),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description: "Manager/owner only: invite a teammate to your company.",
      inputSchema: z.object({
        email: z.string().trim().email().max(120),
        role: z.enum(["member", "admin"]).default("member"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("invite_member", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "invite_member");
      if (limited) return limited;
      const res = await inviteCompanyMember(env.DB, tenant, args as { email: string; role: "member" | "admin" });
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description: "Manager/owner only: remove a non-owner member from the signed-in company after confirmation.",
      inputSchema: z.object({
        email: z.string().trim().email().max(120),
        ...confirmationFields,
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    wrapTool("remove_member", async (args, tenant, ctx) => {
      requireScopes(ctx, ["inventory:write", "org:admin"]);
      const limited = await checkWriteLimit(tenant, "remove_member");
      if (limited) return limited;
      if (!isManagerOrOwner(tenant.role)) {
        return makeRecoverableError("403 Forbidden: Only managers or owners can remove members.");
      }

      const typed = args as { email: string; confirmText?: string; confirmationToken?: string };
      const phrase = `REMOVE ${typed.email.toLowerCase()}`;
      const gate = await enforceDestructiveConfirmation({
        server,
        ctx,
        codec: confirmationCodec,
        tenant,
        tool: "remove_member",
        canonicalArgs: { email: typed.email.toLowerCase() },
        expectedPhrase: phrase,
        actionSummary: `Remove "${typed.email.toLowerCase()}" from "${tenant.orgName}"`,
        fieldLabel: `Type ${phrase} to confirm member removal`,
        providedToken: typed.confirmationToken,
        providedConfirmText: typed.confirmText,
      });
      if (!gate.confirmed) return gate.response as CallToolResult;

      const res = await removeCompanyMember(env.DB, tenant, { email: typed.email });
      if (!res.ok) return makeRecoverableError(res.error);
      return makeToolResult(JSON.stringify(res, null, 2), res);
    }),
  );

  return server;
}

const mcpHandler = createMcpHandler(createServer, {
  legacy: "stateless",
});

function withCorsHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  if (!headers.has("Access-Control-Allow-Origin")) {
    headers.set("Access-Control-Allow-Origin", "*");
  }
  headers.set("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate, mcp-session-id");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function jsonRpcError(status: number, message: string): Response {
  return withCorsHeaders(
    Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status }),
  );
}

export default {
  async fetch(request: Request, envArg: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/login" && request.method === "GET") {
      return new Response(renderLoginPage(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/consent" && request.method === "GET") {
      return new Response(renderConsentPage(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }

    const secret = envArg.BETTER_AUTH_SECRET;
    if (!secret) {
      return new Response("Server configuration error: BETTER_AUTH_SECRET is not set.", { status: 500 });
    }

    const isVitestMock = envArg.HYPERDRIVE?.connectionString?.includes("shared-neon.local");
    const auth = createAuth(
      envArg.DB,
      secret,
      origin,
      isVitestMock
        ? undefined
        : (orgId, orgName) =>
            ensureCompanyStarterInventory(
              envArg as unknown as TenantRouterEnv,
              { orgId, orgName },
              { mode: envArg.EMBED_MODE, ai: envArg.AI },
            ),
    );

    if (url.pathname === "/mcp") {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
          },
        });
      }

      const protectedMcp = requireMcpAuth(
        auth,
        async (req, claims) => {
          const claimCheck = validateVerifiedJwtClaims(claims as Record<string, unknown>, origin);
          if (!claimCheck.ok) {
            return jsonRpcError(claimCheck.status, claimCheck.reason);
          }

          const userId = typeof claims.sub === "string" ? claims.sub : undefined;
          const tokenOrgId = typeof claims.orgId === "string" ? claims.orgId : undefined;
          if (!userId) {
            return jsonRpcError(401, "Access token is missing subject claim.");
          }

          const tenant = await resolveTenantContext({ d1: envArg.DB, userId, tokenOrgId });
          if (!tenant) {
            return jsonRpcError(403, "Forbidden: user is no longer a member of the authorized company.");
          }

          const bearer = req.headers.get("authorization")?.slice("Bearer ".length).trim() ?? "";
          const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];

          return mcpHandler.fetch(req, {
            authInfo: {
              token: bearer,
              clientId: typeof claims.azp === "string" ? claims.azp : "mcp-client",
              scopes,
              expiresAt: claimCheck.expiresAt,
              resource: new URL(`${origin}/mcp`),
              resourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
              extra: {
                userId: tenant.userId,
                orgId: tenant.orgId,
                orgName: tenant.orgName,
                role: tenant.role,
                email: tenant.email,
                tier: tenant.tier,
                requestId: tenant.requestId,
              },
            } as Parameters<typeof mcpHandler.fetch>[1] extends infer O ? (O extends { authInfo?: infer A } ? A : never) : never,
          });
        },
        { resource: `${origin}/mcp` },
      );

      return withCorsHeaders(await protectedMcp(request));
    }

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      const rewritten = new URL(request.url);
      rewritten.pathname = "/.well-known/oauth-authorization-server/api/auth";
      return auth.handler(new Request(rewritten.toString(), request));
    }

    return auth.handler(request);
  },

  async queue(batch: MessageBatch<unknown>, envArg: Env): Promise<void> {
    await withSpan(
      "queue.inventory_imports.batch",
      { attributes: { queue: batch.queue, count: batch.messages.length } },
      async () => {
        for (const msg of batch.messages) {
          const parsed = ImportQueueMessageSchema.safeParse(msg.body);
          if (!parsed.success) {
            msg.ack();
            continue;
          }
          try {
            await processInventoryImportBatchMessage({
              d1: envArg.DB,
              routerEnv: envArg as unknown as TenantRouterEnv,
              message: parsed.data,
            });
            msg.ack();
          } catch {
            msg.retry();
          }
        }
      },
    );
  },
} satisfies ExportedHandler<Env>;
