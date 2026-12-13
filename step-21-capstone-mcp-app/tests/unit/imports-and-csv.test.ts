import { describe, expect, it, vi } from "vitest";
import type { SqlExecutor } from "../../src/db";
import {
  canImportInventory,
  enqueueBulkInventoryImport,
  EXPECTED_CSV_HEADER,
  IMPORT_BATCH_SIZE,
  MAX_CSV_BYTES,
  MAX_IMPORT_ROWS,
  parseInventoryCsvRow,
  processInventoryImportBatchMessage,
  splitCsvLine,
  validateInventoryCsvHeader,
} from "../../src/imports";
import type { TenantRouterEnv } from "../../src/router";
import type { TenantContext } from "../../src/tenant";

const dbQueries: string[] = [];
const cancelledUpdates: Array<{ orgId: string; importId: string }> = [];

vi.mock("../../src/db", async () => {
  const actual = await vi.importActual<typeof import("../../src/db")>("../../src/db");
  return {
    ...actual,
    forTenant: async <T>(
      _connStr: string,
      orgId: string,
      fn: (db: SqlExecutor) => Promise<T>,
    ) => {
      const fakeDb: SqlExecutor = {
        async query<R = Record<string, unknown>>(sql: string, params: unknown[] = []) {
          dbQueries.push(sql);
          if (sql.includes("SET status = 'cancelled'")) {
            cancelledUpdates.push({ orgId, importId: String(params[1] ?? "") });
          }
          return { rows: [] as R[], rowCount: 0 };
        },
      };
      return fn(fakeDb);
    },
  };
});

const HEADER = EXPECTED_CSV_HEADER.join(",");

const OWNER_TENANT: TenantContext = {
  orgId: "org_alpha",
  orgName: "Alpha Store",
  userId: "user_owner",
  role: "owner",
  email: "owner@alpha.test",
  tier: "shared",
  requestId: "req_imp_1",
};

const VIEWER_TENANT: TenantContext = {
  ...OWNER_TENANT,
  userId: "user_viewer",
  role: "viewer",
};

function makeRouterEnv(): TenantRouterEnv {
  return {
    HYPERDRIVE: {
      connectionString: "postgresql://stockroom_app:test@shared-neon.local:5432/neondb",
    },
    APP_DATABASE_URL: "postgresql://stockroom_app:test@shared-neon.local:5432/neondb",
  };
}

describe("Bulk CSV Import Parsing, Limits & Queue Consumer Security", () => {
  it("enforces company roles allowed to queue imports via canImportInventory", () => {
    expect(canImportInventory("owner")).toBe(true);
    expect(canImportInventory("admin")).toBe(true);
    expect(canImportInventory("manager")).toBe(true);
    expect(canImportInventory("member")).toBe(true);
    expect(canImportInventory("staff")).toBe(true);
    expect(canImportInventory("OWNER")).toBe(true);
    expect(canImportInventory("viewer")).toBe(false);
    expect(canImportInventory("guest")).toBe(false);
    expect(canImportInventory("")).toBe(false);
  });

  it("parses RFC-style quoted CSV fields, escaped quotes, and rejects unclosed quotes", () => {
    expect(splitCsvLine('SKU-1,"Basmati Rice, 5kg",sup_1,9.50,20,40,15')).toEqual([
      "SKU-1",
      "Basmati Rice, 5kg",
      "sup_1",
      "9.50",
      "20",
      "40",
      "15",
    ]);

    expect(splitCsvLine('SKU-2,"Tea ""Assam"" 1kg",sup_2,8.20,18,36,11')).toEqual([
      "SKU-2",
      'Tea "Assam" 1kg',
      "sup_2",
      "8.20",
      "18",
      "36",
      "11",
    ]);

    expect(splitCsvLine('SKU-3,"Unclosed quote,sup_1,1.00,5,10,5')).toBeNull();
  });

  it("validates the 7-column CSV header and rejects reordered or missing columns", () => {
    expect(validateInventoryCsvHeader(HEADER)).toBe(true);
    expect(validateInventoryCsvHeader(`  ${HEADER}  `)).toBe(true);
    expect(validateInventoryCsvHeader("sku,productName,supplierId")).toBe(false);
    expect(validateInventoryCsvHeader("productName,sku,supplierId,unitCostUsd,reorderPoint,reorderQty,openingQty")).toBe(false);
  });

  it("normalizes SKU to uppercase and rejects invalid numeric bounds per row", () => {
    const valid = parseInventoryCsvRow("sku-milk-1l,Fresh Milk 1L,sup_karakoram,1.50,10,30,25");
    expect(valid).toEqual({
      ok: true,
      data: {
        sku: "SKU-MILK-1L",
        productName: "Fresh Milk 1L",
        supplierId: "sup_karakoram",
        unitCostCents: 150,
        reorderPoint: 10,
        reorderQty: 30,
        openingQty: 25,
      },
    });

    expect(parseInventoryCsvRow(",Milk,sup_1,1.50,10,30,25")).toMatchObject({ ok: false });
    expect(parseInventoryCsvRow("SKU-1,,sup_1,1.50,10,30,25")).toMatchObject({ ok: false });
    expect(parseInventoryCsvRow("SKU-1,Milk,,1.50,10,30,25")).toMatchObject({ ok: false });
    expect(parseInventoryCsvRow("SKU-1,Milk,sup_1,-5,10,30,25")).toMatchObject({ ok: false });
    expect(parseInventoryCsvRow("SKU-1,Milk,sup_1,1.50,10.5,30,25")).toMatchObject({ ok: false });
    expect(parseInventoryCsvRow("SKU-1,Milk,sup_1,1.50,10,0,25")).toMatchObject({ ok: false });
    expect(parseInventoryCsvRow("SKU-1,Milk,sup_1,1.50,10,30,-1")).toMatchObject({ ok: false });
    expect(parseInventoryCsvRow("SKU-1,Milk,sup_1,1.50,10,30")).toMatchObject({ ok: false });
  });

  it("blocks unauthorized role, oversized payloads, empty files, bad headers, and >500-row imports", async () => {
    const sent: unknown[] = [];
    const queue = { async sendBatch(msgs: unknown[]) { sent.push(...msgs); } } as unknown as Queue;
    const routerEnv = makeRouterEnv();

    const forbidden = await enqueueBulkInventoryImport({
      queue,
      routerEnv,
      tenant: VIEWER_TENANT,
      csv: `${HEADER}\nSKU-1,Tea,sup_1,1.50,10,20,5`,
    });
    expect(forbidden).toMatchObject({ ok: false });
    if (!forbidden.ok) expect(forbidden.error).toContain("403 Forbidden");

    const tooBig = await enqueueBulkInventoryImport({
      queue,
      routerEnv,
      tenant: OWNER_TENANT,
      csv: `${HEADER}\n${"a".repeat(MAX_CSV_BYTES)}`,
    });
    expect(tooBig).toMatchObject({ ok: false });

    const headerOnly = await enqueueBulkInventoryImport({
      queue,
      routerEnv,
      tenant: OWNER_TENANT,
      csv: HEADER,
    });
    expect(headerOnly).toMatchObject({ ok: false });

    const badHeader = await enqueueBulkInventoryImport({
      queue,
      routerEnv,
      tenant: OWNER_TENANT,
      csv: "wrong,header\n1,2",
    });
    expect(badHeader).toMatchObject({ ok: false });

    const tooManyRows = [
      HEADER,
      ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `SKU-${i},Item ${i},sup_1,1.00,5,10,5`),
    ].join("\n");
    const rowLimit = await enqueueBulkInventoryImport({
      queue,
      routerEnv,
      tenant: OWNER_TENANT,
      csv: tooManyRows,
    });
    expect(rowLimit).toMatchObject({ ok: false });
    expect(sent).toHaveLength(0);
  });

  it("splits multi-batch valid CSV imports into IMPORT_BATCH_SIZE queue batches", async () => {
    dbQueries.length = 0;
    const sent: Array<{ body: { batchIndex: number; totalBatches: number; rows: unknown[] } }> = [];
    const queue = {
      async sendBatch(msgs: Array<{ body: { batchIndex: number; totalBatches: number; rows: unknown[] } }>) {
        sent.push(...msgs);
      },
    } as unknown as Queue;

    const csv = [
      HEADER,
      ...Array.from({ length: IMPORT_BATCH_SIZE + 5 }, (_, i) => `SKU-${i},Item ${i},sup_1,2.00,10,20,15`),
    ].join("\n");

    const res = await enqueueBulkInventoryImport({
      queue,
      routerEnv: makeRouterEnv(),
      tenant: OWNER_TENANT,
      csv,
    });

    expect(res).toMatchObject({
      ok: true,
      status: "queued",
      totalRows: IMPORT_BATCH_SIZE + 5,
      totalBatches: 2,
    });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.body.rows).toHaveLength(IMPORT_BATCH_SIZE);
    expect(sent[1]?.body.rows).toHaveLength(5);
    expect(dbQueries.some((q) => q.includes("INSERT INTO public.inventory_imports"))).toBe(true);
  });

  it("cancels queued import batch mid-run when user was removed or downgraded in D1", async () => {
    cancelledUpdates.length = 0;
    let membershipResult: { orgId: string; orgName: string; role: string; email: string } | null = null;
    const fakeD1 = {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return membershipResult;
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    const message = {
      kind: "bulk_inventory_import_batch" as const,
      importId: "imp_test_1",
      tenant: { orgId: "org_alpha", userId: "user_1", requestId: "req_1" },
      envelope: { orgId: "org_alpha", userId: "user_1", requestId: "req_1" },
      batchIndex: 0,
      totalBatches: 1,
      rows: [{ rowNum: 2, rawLine: "SKU-NEW,New Item,sup_1,1.00,5,10,5" }],
    };

    // Case 1: removed mid-run -> cancelled cleanly without applying rows
    membershipResult = null;
    const removedRes = await processInventoryImportBatchMessage({
      d1: fakeD1,
      routerEnv: makeRouterEnv(),
      message,
    });
    expect(removedRes).toEqual({ applied: 0, failed: 0, skippedCancelled: true });

    // Case 2: downgraded to 'viewer' mid-run -> cancelled cleanly without applying rows
    membershipResult = { orgId: "org_alpha", orgName: "Alpha Store", role: "viewer", email: "u@a.test" };
    const demotedRes = await processInventoryImportBatchMessage({
      d1: fakeD1,
      routerEnv: makeRouterEnv(),
      message,
    });
    expect(demotedRes).toEqual({ applied: 0, failed: 0, skippedCancelled: true });
    expect(cancelledUpdates).toHaveLength(2);
  });
});
