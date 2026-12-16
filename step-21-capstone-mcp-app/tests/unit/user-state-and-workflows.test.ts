import { env, runDurableObjectAlarm } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import initSql from "../../migrations/0001_init.sql?raw";
import type { SqlExecutor } from "../../src/db";

const sqlCalls: Array<{ orgId: string; sql: string; params: unknown[] }> = [];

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
          sqlCalls.push({ orgId, sql: sql.replace(/\s+/g, " ").trim(), params });
          return { rows: [] as R[], rowCount: 0 };
        },
      };
      return fn(fakeDb);
    },
  };
});

import { getUserStateStub, WRITE_RATE_LIMIT_MAX, READ_RATE_LIMIT_MAX, EMBEDDING_RATE_LIMIT_MAX, DRAFT_IDLE_TTL_MS } from "../../src/user-state";
import {
  isWaitForEventTimeoutError,
  PO_DECISION_EVENT_TYPE,
  PO_DELIVERY_EVENT_TYPE,
  PurchaseOrderApprovalWorkflow,
} from "../../src/workflows";
import type { TenantContext } from "../../src/tenant";

const TENANT_A: TenantContext = {
  orgId: "org_wf_alpha",
  orgName: "Alpha Store",
  userId: "user_creator_a",
  role: "member",
  email: "creator@alpha.test",
  tier: "shared",
  requestId: "req_wf_1",
};

function makeWorkflowStep(options: {
  decision?: { approved: boolean; actorUserId: string; reason?: string } | "timeout";
  delivery?: { receivedByUserId: string } | "timeout";
}) {
  return {
    async do<T>(_name: string, fn: () => Promise<T>): Promise<T> {
      return fn();
    },
    async waitForEvent<T>(name: string): Promise<{ payload: T }> {
      if (name === "wait-manager-approval") {
        if (options.decision === "timeout") {
          throw new Error("Timed out waiting for manager approval.");
        }
        return { payload: options.decision as T };
      }
      if (name === "wait-delivery-receipt") {
        if (options.delivery === "timeout") {
          throw new Error("Timed out waiting for delivery receipt.");
        }
        return { payload: options.delivery as T };
      }
      throw new Error(`Unexpected event wait: ${name}`);
    },
    async sleep() {},
    async sleepUntil() {},
  };
}

function runPoWorkflow(
  event: {
    payload: { envelope: { orgId: string; userId: string; requestId: string }; poId: string };
    instanceId: string;
    workflowName: string;
    timestamp: Date;
  },
  step: ReturnType<typeof makeWorkflowStep>,
) {
  return PurchaseOrderApprovalWorkflow.prototype.run.call(
    { env } as unknown as PurchaseOrderApprovalWorkflow,
    event as never,
    step as never,
  );
}

describe("UserState Durable Object & PurchaseOrderApprovalWorkflow", () => {
  beforeAll(async () => {
    for (const stmt of initSql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }

    const nowIso = "2026-12-12T00:00:00.000Z";
    await env.DB.batch([
      env.DB.prepare("INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind("user_creator_a", "Creator A", "creator@a.test", nowIso, nowIso),
      env.DB.prepare("INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind("user_mgr_a", "Manager A", "mgr@a.test", nowIso, nowIso),
      env.DB.prepare("INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind("user_demoted_a", "Demoted A", "demoted@a.test", nowIso, nowIso),
      env.DB.prepare("INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind("org_wf_alpha", "Alpha Store", "alpha-wf", nowIso),
      env.DB.prepare("INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind("m_cr", "org_wf_alpha", "user_creator_a", "member", nowIso),
      env.DB.prepare("INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind("m_mgr", "org_wf_alpha", "user_mgr_a", "owner", nowIso),
      env.DB.prepare("INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)").bind("m_dem", "org_wf_alpha", "user_demoted_a", "member", nowIso),
    ]);
  });

  it("enforces PO draft quantity bounds, 20-line limit, empty-patch rejection, and TTL expiry", async () => {
    const stub = getUserStateStub(env.USER_STATE, { orgId: "org_do_1", userId: "usr_do_1" });
    await stub.clearDraft();

    const empty = await stub.addToDraft({ orgId: "org_do_1", userId: "usr_do_1" });
    expect(empty).toMatchObject({ ok: false });

    const first = await stub.addToDraft({
      orgId: "org_do_1",
      userId: "usr_do_1",
      supplierId: "sup_indus",
      items: [{ productId: "prod_rice", quantity: 10 }],
    }, 1_000);
    expect(first).toMatchObject({ ok: true });

    const merged = await stub.addToDraft({
      orgId: "org_do_1",
      userId: "usr_do_1",
      items: [{ productId: "prod_rice", quantity: 15 }],
    }, 2_000);
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.draft.items).toEqual([{ productId: "prod_rice", quantity: 25 }]);
    }

    const overMaxQty = await stub.addToDraft({
      orgId: "org_do_1",
      userId: "usr_do_1",
      items: [{ productId: "prod_rice", quantity: 9_990 }],
    }, 3_000);
    expect(overMaxQty).toMatchObject({ ok: false });

    // Adding 20 more unique SKUs exceeds the 20-line limit (already holds prod_rice)
    const manyItems = Array.from({ length: 20 }, (_, i) => ({ productId: `prod_${i}`, quantity: 1 }));
    const overLineLimit = await stub.addToDraft({
      orgId: "org_do_1",
      userId: "usr_do_1",
      items: manyItems,
    }, 4_000);
    expect(overLineLimit).toMatchObject({ ok: false });

    // Past TTL expires automatically on read
    const expired = await stub.getDraft(4_000 + DRAFT_IDLE_TTL_MS + 1);
    expect(expired).toBeNull();

    // Alarm cleanup clears expired draft cleanly
    await stub.addToDraft({
      orgId: "org_do_1",
      userId: "usr_do_1",
      notes: "Alarm cleanup check",
    });
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
    expect(await stub.getDraft()).toBeNull();
  });

  it("enforces independent write, read, and embedding sliding-window rate limits per DO", async () => {
    const stub = getUserStateStub(env.USER_STATE, { orgId: "org_rl_1", userId: "usr_rl_1" });
    const baseMs = 5_000_000;

    for (let i = 0; i < WRITE_RATE_LIMIT_MAX; i++) {
      const check = await stub.checkAndConsumeWriteRateLimit(baseMs + i);
      expect(check.allowed).toBe(true);
    }
    const blockedWrite = await stub.checkAndConsumeWriteRateLimit(baseMs + 100);
    expect(blockedWrite.allowed).toBe(false);
    expect(blockedWrite.remaining).toBe(0);

    // Read limit remains independent of exhausted write bucket
    const readCheck = await stub.checkAndConsumeReadRateLimit(baseMs + 100);
    expect(readCheck).toMatchObject({ allowed: true, limit: READ_RATE_LIMIT_MAX });

    // Embedding limit remains independent as well
    const embedCheck = await stub.checkAndConsumeEmbeddingRateLimit(baseMs + 100);
    expect(embedCheck).toMatchObject({ allowed: true, limit: EMBEDDING_RATE_LIMIT_MAX });

    // Sliding window resets after 60s
    const afterWindow = await stub.checkAndConsumeWriteRateLimit(baseMs + 60_001);
    expect(afterWindow.allowed).toBe(true);
  });

  it("cancels unapproved PO in Workflow when 7-day approval wait times out", async () => {
    sqlCalls.length = 0;
    const res = await runPoWorkflow(
      {
        payload: {
          envelope: { orgId: TENANT_A.orgId, userId: "user_creator_a", requestId: "req_1" },
          poId: "po_timeout",
        },
        instanceId: "wf_inst_1",
        workflowName: "learn-mcp-step-21-po-approval",
        timestamp: new Date(),
      },
      makeWorkflowStep({ decision: "timeout" }),
    );

    expect(res).toEqual({ status: "expired_cancelled", poId: "po_timeout" });
    expect(sqlCalls.some((c) => c.sql.includes("SET status = 'cancelled'"))).toBe(true);
  });

  it("auto-cancels PO in Workflow if requester left the company before approval applies", async () => {
    sqlCalls.length = 0;
    const res = await runPoWorkflow(
      {
        payload: {
          envelope: { orgId: TENANT_A.orgId, userId: "user_removed_ghost", requestId: "req_2" },
          poId: "po_left",
        },
        instanceId: "wf_inst_2",
        workflowName: "learn-mcp-step-21-po-approval",
        timestamp: new Date(),
      },
      makeWorkflowStep({
        decision: { approved: true, actorUserId: "user_mgr_a" },
      }),
    );

    expect(res).toEqual({ status: "cancelled_creator_left", poId: "po_left" });
    expect(sqlCalls.some((c) => c.sql.includes("requester left company"))).toBe(true);
  });

  it("refuses PO approval in Workflow if approver was demoted to non-manager", async () => {
    sqlCalls.length = 0;
    const res = await runPoWorkflow(
      {
        payload: {
          envelope: { orgId: TENANT_A.orgId, userId: "user_creator_a", requestId: "req_3" },
          poId: "po_demoted",
        },
        instanceId: "wf_inst_3",
        workflowName: "learn-mcp-step-21-po-approval",
        timestamp: new Date(),
      },
      makeWorkflowStep({
        decision: { approved: true, actorUserId: "user_demoted_a" },
      }),
    );

    expect(res).toEqual({ status: "refused_approver_demoted", poId: "po_demoted" });
  });

  it("completes PO approval + delivery receipt OR flags overdue delivery reminder", async () => {
    expect(PO_DECISION_EVENT_TYPE).toBe("po-decision");
    expect(PO_DELIVERY_EVENT_TYPE).toBe("po-delivery");

    const received = await runPoWorkflow(
      {
        payload: {
          envelope: { orgId: TENANT_A.orgId, userId: "user_creator_a", requestId: "req_4" },
          poId: "po_ok",
        },
        instanceId: "wf_inst_4",
        workflowName: "learn-mcp-step-21-po-approval",
        timestamp: new Date(),
      },
      makeWorkflowStep({
        decision: { approved: true, actorUserId: "user_mgr_a" },
        delivery: { receivedByUserId: "user_creator_a" },
      }),
    );
    expect(received).toEqual({ status: "received", poId: "po_ok" });

    sqlCalls.length = 0;
    const overdue = await runPoWorkflow(
      {
        payload: {
          envelope: { orgId: TENANT_A.orgId, userId: "user_creator_a", requestId: "req_5" },
          poId: "po_overdue",
        },
        instanceId: "wf_inst_5",
        workflowName: "learn-mcp-step-21-po-approval",
        timestamp: new Date(),
      },
      makeWorkflowStep({
        decision: { approved: true, actorUserId: "user_mgr_a" },
        delivery: "timeout",
      }),
    );
    expect(overdue).toEqual({ status: "overdue_reminder_recorded", poId: "po_overdue" });
    expect(sqlCalls.some((c) => c.sql.includes("reminder_sent_at = NOW()"))).toBe(true);
  });

  it("re-throws non-timeout waitForEvent errors instead of cancelling an active PO", async () => {
    expect(isWaitForEventTimeoutError(new Error("Workflow waitForEvent timed out"))).toBe(true);
    expect(isWaitForEventTimeoutError(new Error("D1 connection reset"))).toBe(false);

    sqlCalls.length = 0;
    await expect(
      runPoWorkflow(
        {
          payload: {
            envelope: { orgId: TENANT_A.orgId, userId: "user_creator_a", requestId: "req_6" },
            poId: "po_transient",
          },
          instanceId: "wf_inst_6",
          workflowName: "learn-mcp-step-21-po-approval",
          timestamp: new Date(),
        },
        {
          async do<T>(_name: string, fn: () => Promise<T>): Promise<T> {
            return fn();
          },
          async waitForEvent(): Promise<never> {
            throw new Error("Transient RPC failure");
          },
          async sleep() {},
          async sleepUntil() {},
        },
      ),
    ).rejects.toThrow("Transient RPC failure");
    expect(sqlCalls.some((c) => c.sql.includes("status = 'cancelled'"))).toBe(false);
  });
});
