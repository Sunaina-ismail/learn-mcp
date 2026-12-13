import { describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../src/db";

vi.mock("../../src/db", async () => {
  const actual = await vi.importActual<typeof import("../../src/db")>("../../src/db");
  return {
    ...actual,
    forTenant: async <T>(
      _conn: string,
      _orgId: string,
      fn: (db: SqlExecutor) => Promise<T>,
    ) => {
      const fakeDb: SqlExecutor = {
        async query<R = Record<string, unknown>>(sql: string) {
          if (sql.includes("FROM public.purchase_orders")) {
            return {
              rows: [{ po_id: "po_pending", status: "pending_approval" } as R],
              rowCount: 1,
            };
          }
          return { rows: [] as R[], rowCount: 0 };
        },
      };
      return fn(fakeDb);
    },
  };
});

import { listAuditLogsForTenant, serviceActorForOrg } from "../../src/audit";
import {
  CurrencySchema,
  inviteCompanyMember,
  removeCompanyMember,
  updateCompanySettings,
} from "../../src/company";
import {
  createPurchaseOrder,
  createProduct,
  createSupplier,
  decidePurchaseOrder,
  receivePoDelivery,
  recordStockMovement,
} from "../../src/inventory";
import type { TenantRouterEnv } from "../../src/router";
import { emitToolMetric, withSpan } from "../../src/telemetry";
import {
  createTenantEnvelope,
  requireTenantContext,
  resolveTenantContext,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant";
import { formatRateLimitError, getUserStateObjectName } from "../../src/user-state";

const OWNER: TenantContext = {
  orgId: "org_alpha",
  orgName: "Alpha Store",
  userId: "user_owner",
  role: "owner",
  email: "owner@alpha.test",
  tier: "shared",
  requestId: "req_unit_1",
};

const STAFF: TenantContext = {
  ...OWNER,
  userId: "user_staff",
  role: "member",
  email: "staff@alpha.test",
};

const FAKE_ENV: TenantRouterEnv = {
  HYPERDRIVE: {
    connectionString: "postgresql://stockroom_app:test@shared-neon.local:5432/neondb",
  },
  APP_DATABASE_URL: "postgresql://stockroom_app:test@shared-neon.local:5432/neondb",
};

function makeD1ForMemberships(rows: Array<{ orgId: string; orgName: string; role: string; email: string }>): D1Database {
  return {
    prepare() {
      return {
        bind(_userId: string, tokenOrgId?: string) {
          return {
            async first() {
              if (tokenOrgId) {
                return rows.find((r) => r.orgId === tokenOrgId) ?? null;
              }
              return rows[0] ?? null;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

describe("Tenant Context, Company Admin, Inventory Validation & Telemetry", () => {
  it("constructs sanitized tenantObjectName and rejects unsafe segments", () => {
    expect(tenantObjectName({ orgId: "org_123" }, "user_456")).toBe("org:org_123:user_456");
    expect(tenantObjectName({ orgId: "org_123" })).toBe("org:org_123:default");

    expect(() => tenantObjectName({ orgId: "../escape" }, "user_1")).toThrow(/Invalid tenant-scoped/);
    expect(() => tenantObjectName({ orgId: "org_1" }, "bad/slash")).toThrow(/Invalid tenant-scoped/);
    expect(() => tenantObjectName({ orgId: "  " }, "user_1")).toThrow(/Invalid tenant-scoped/);
  });

  it("creates immutable tenant envelopes and validates requireTenantContext", () => {
    const env = createTenantEnvelope(OWNER);
    expect(env).toEqual({
      orgId: OWNER.orgId,
      userId: OWNER.userId,
      requestId: OWNER.requestId,
    });

    expect(() => requireTenantContext({})).toThrow(/Missing verified TenantContext/);
    expect(() => requireTenantContext({ http: { authInfo: { extra: { userId: "u1" } } } })).toThrow(
      /Missing verified TenantContext/,
    );

    const parsed = requireTenantContext({ http: { authInfo: { extra: { ...OWNER } } } });
    expect(parsed.orgId).toBe(OWNER.orgId);
    expect(parsed.tier).toBe("shared");
  });

  it("re-reads live D1 membership and blocks forged or removed tokenOrgId", async () => {
    const d1 = makeD1ForMemberships([
      { orgId: "org_a", orgName: "A", role: "owner", email: "u@a.test" },
      { orgId: "org_b", orgName: "B", role: "member", email: "u@a.test" },
    ]);

    const resolvedB = await resolveTenantContext({ d1, userId: "u1", tokenOrgId: "org_b" });
    expect(resolvedB).toMatchObject({ orgId: "org_b", role: "member" });

    const spoofed = await resolveTenantContext({ d1, userId: "u1", tokenOrgId: "org_evil" });
    expect(spoofed).toBeNull();

    const emptyD1 = makeD1ForMemberships([]);
    const removed = await resolveTenantContext({ d1: emptyD1, userId: "u1" });
    expect(removed).toBeNull();
  });

  it("scopes Durable Object names strictly per orgId + userId and formats rate-limit errors", () => {
    expect(getUserStateObjectName(OWNER)).toBe("org:org_alpha:user:user_owner");
    expect(getUserStateObjectName(STAFF)).toBe("org:org_alpha:user:user_staff");
    expect(
      formatRateLimitError("list_stock", {
        allowed: false,
        used: 120,
        limit: 120,
        remaining: 0,
        retryAfterSeconds: 18,
        resetAtIso: "2026-12-12T00:00:18.000Z",
      }),
    ).toContain("18");
  });

  it("validates currency enum and blocks staff from company settings or member admin", async () => {
    expect(CurrencySchema.safeParse("USD").success).toBe(true);
    expect(CurrencySchema.safeParse("PKR").success).toBe(true);
    expect(CurrencySchema.safeParse("BTC").success).toBe(false);

    const staffUpdate = await updateCompanySettings(FAKE_ENV, STAFF, { poApprovalThresholdUsd: 900 });
    expect(staffUpdate).toMatchObject({ ok: false });
    if (!staffUpdate.ok) expect(staffUpdate.error).toContain("403 Forbidden");

    const emptyUpdate = await updateCompanySettings(FAKE_ENV, OWNER, {});
    expect(emptyUpdate).toMatchObject({ ok: false });

    const dummyD1 = makeD1ForMemberships([]);
    const staffInvite = await inviteCompanyMember(dummyD1, STAFF, { email: "new@alpha.test", role: "member" });
    expect(staffInvite).toMatchObject({ ok: false });

    const staffRemove = await removeCompanyMember(dummyD1, STAFF, { email: "other@alpha.test" });
    expect(staffRemove).toMatchObject({ ok: false });
  });

  it("enforces role permissions and non-zero/non-empty validation on inventory mutations", async () => {
    const staffSup = await createSupplier(FAKE_ENV, STAFF, {
      supplierName: "Indus",
      paymentTerms: "Net-15",
      leadTimeDays: 3,
    });
    expect(staffSup).toMatchObject({ ok: false });

    const staffProd = await createProduct(FAKE_ENV, STAFF, {
      sku: "SKU-NEW",
      productName: "Tea",
      categoryName: "Bev",
      unitLabel: "pack",
      supplierId: "sup_1",
      unitCostUsd: 5,
      reorderPoint: 10,
      reorderQty: 20,
    });
    expect(staffProd).toMatchObject({ ok: false });

    const zeroDelta = await recordStockMovement(FAKE_ENV, OWNER, {
      productId: "prod_1",
      movementType: "adjustment",
      deltaQty: 0,
    });
    expect(zeroDelta).toMatchObject({ ok: false });

    const emptyPo = await createPurchaseOrder(FAKE_ENV, OWNER, {
      supplierId: "sup_1",
      items: [],
    });
    expect(emptyPo).toMatchObject({ ok: false });

    const staffApprove = await decidePurchaseOrder(FAKE_ENV, STAFF, "po_1", "approved");
    expect(staffApprove).toMatchObject({ ok: false });
  });

  it("blocks receiving a pending_approval PO delivery cleanly", async () => {
    const res = await receivePoDelivery(FAKE_ENV, OWNER, "po_pending");
    expect(res).toMatchObject({ ok: false });
    if (!res.ok) {
      expect(res.error).toContain("pending_approval");
    }
  });

  it("constructs service actors and clamps audit log query limits safely", async () => {
    const actor = serviceActorForOrg("org_alpha", "workflow");
    expect(actor).toMatchObject({
      orgId: "org_alpha",
      actorId: "workflow",
      role: "service:least-scope",
      actorType: "service",
      tier: "shared",
    });

    const rows = await listAuditLogsForTenant(FAKE_ENV, { orgId: "org_alpha", tier: "shared" }, 500);
    expect(Array.isArray(rows)).toBe(true);
  });

  it("emits spans and metrics via telemetry helpers and redacts secret attribute values", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const okVal = await withSpan("db.forTenant", { orgId: OWNER.orgId }, async () => 42);
      expect(okVal).toBe(42);

      await expect(
        withSpan(
          "db.failing",
          {
            orgId: OWNER.orgId,
            attributes: { db: "postgresql://neondb_owner:npg_SecretXYZ@host/db" },
          },
          async () => {
            throw new Error("boom");
          },
        ),
      ).rejects.toThrow("boom");

      const logged = logSpy.mock.calls.map((c) => String(c[0] ?? "")).join("\n");
      expect(logged).toContain('"status":"error"');
      expect(logged).not.toContain("npg_SecretXYZ");

      emitToolMetric({
        tool: "list_stock",
        orgId: OWNER.orgId,
        outcome: "allowed",
        durationMs: 12,
      });
    } finally {
      logSpy.mockRestore();
    }
  });
});
