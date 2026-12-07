import { env, introspectWorkflow, SELF, createExecutionContext } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import initSql from "../../migrations/0001_init.sql?raw";
import {
  BILLING_PLANS,
  checkAndConsumeOrgQuota,
  createStripeCheckoutSessionForOrg,
  getCompanyPlanAndUsage,
  getOrgPlanFromDb,
  isChatGptDirectoryListing,
  processVerifiedStripeEvent,
  resolveTrustedBillingOrigin,
} from "../../src/billing";
import { enqueueOrderImport } from "../../src/imports";
import worker from "../../src/index";
import type { TenantRouterEnv } from "../../src/router";
import type { TenantContext } from "../../src/tenant";
import { getCompanyUsageStub } from "../../src/user-state";
import { startSalesReportJob } from "../../src/workflows";

interface TenantRow {
  org_id: string;
  tier: string;
  db_binding: string;
  plan: string;
  plan_updated_at: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_subscription_status: string;
  last_stripe_event_created: number;
  last_stripe_event_id: string | null;
}

interface CheckoutRow {
  org_id: string;
  session_id: string;
  target_plan: string;
  created_by_user_id: string;
  status: string;
  stripe_subscription_id: string | null;
}

interface ImportRow {
  org_id: string;
  import_id: string;
  user_id: string;
  status: string;
  refused_reason: string | null;
  total_rows: number;
  total_batches: number;
}

interface ReportRow {
  org_id: string;
  report_id: string;
  user_id: string;
  status: string;
  current_step: string;
  refused_reason: string | null;
}

const billingState = {
  tenants: new Map<string, TenantRow>(),
  checkoutSessions: new Map<string, CheckoutRow>(),
  webhookEvents: new Set<string>(),
  lookupMap: new Map<string, string>(),
  imports: new Map<string, ImportRow>(),
  importRows: new Map<string, Array<{ row_num: number; status: string; error_message: string | null }>>(),
  reports: new Map<string, ReportRow>(),
  ordersCreated: [] as Array<{ org_id: string; order_id: string }>,
};

vi.mock("pg", () => {
  class MockPgClient {
    private currentTenantId: string | null = null;
    private stripeLookupKey: string | null = null;

    constructor(_config: { connectionString: string }) {}
    on(_event: string, _listener: (...args: unknown[]) => void): this {
      return this;
    }
    async connect(): Promise<void> {}
    async end(): Promise<void> {}

    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();

      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        if (normalized !== "BEGIN") {
          this.currentTenantId = null;
          this.stripeLookupKey = null;
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("SELECT set_config('app.tenant_id'")) {
        this.currentTenantId = String(params[0] ?? "");
        return { rows: [{ set_config: this.currentTenantId }], rowCount: 1 };
      }

      if (normalized.startsWith("SELECT set_config('app.stripe_lookup_key'")) {
        this.stripeLookupKey = String(params[0] ?? "");
        return { rows: [{ set_config: this.stripeLookupKey }], rowCount: 1 };
      }

      if (normalized.includes("FROM public.stripe_session_lookup WHERE lookup_key = $1")) {
        const key = String(params[0] ?? "");
        if (this.stripeLookupKey !== key) return { rows: [], rowCount: 0 };
        const orgId = billingState.lookupMap.get(key);
        return orgId ? { rows: [{ org_id: orgId }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      const tenantOrg = this.currentTenantId;

      if (normalized.startsWith("INSERT INTO public.stripe_session_lookup")) {
        const key = String(params[0] ?? "");
        const orgId = String(params[1] ?? "");
        if (tenantOrg !== orgId) throw new Error("RLS check violation on stripe_session_lookup");
        if (!billingState.lookupMap.has(key)) billingState.lookupMap.set(key, orgId);
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO public.tenants")) {
        const orgId = String(params[0] ?? "");
        if (!billingState.tenants.has(orgId)) {
          billingState.tenants.set(orgId, {
            org_id: orgId,
            tier: "shared",
            db_binding: "HYPERDRIVE",
            plan: "free",
            plan_updated_at: new Date().toISOString(),
            stripe_customer_id: null,
            stripe_subscription_id: null,
            stripe_subscription_status: "none",
            last_stripe_event_created: 0,
            last_stripe_event_id: null,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.includes("SELECT tier, db_binding FROM public.tenants WHERE org_id = $1")) {
        const orgId = String(params[0] ?? "");
        if (tenantOrg !== orgId) return { rows: [], rowCount: 0 };
        const row = billingState.tenants.get(orgId);
        return row ? { rows: [{ tier: row.tier, db_binding: row.db_binding }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (normalized.includes("SELECT plan, plan_updated_at::TEXT AS plan_updated_at, stripe_subscription_id")) {
        const orgId = String(params[0] ?? "");
        if (tenantOrg !== orgId) return { rows: [], rowCount: 0 };
        const row = billingState.tenants.get(orgId);
        return row
          ? {
              rows: [
                {
                  plan: row.plan,
                  plan_updated_at: row.plan_updated_at,
                  stripe_subscription_id: row.stripe_subscription_id,
                  stripe_subscription_status: row.stripe_subscription_status,
                },
              ],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 };
      }

      if (normalized.includes("SELECT plan, stripe_subscription_id, stripe_subscription_status, last_stripe_event_created FROM public.tenants")) {
        const orgId = String(params[0] ?? "");
        if (tenantOrg !== orgId) return { rows: [], rowCount: 0 };
        const row = billingState.tenants.get(orgId);
        return row
          ? {
              rows: [
                {
                  plan: row.plan,
                  stripe_subscription_id: row.stripe_subscription_id,
                  stripe_subscription_status: row.stripe_subscription_status,
                  last_stripe_event_created: row.last_stripe_event_created,
                },
              ],
              rowCount: 1,
            }
          : { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("UPDATE public.tenants SET plan = $2")) {
        const orgId = String(params[0] ?? "");
        if (tenantOrg !== orgId) return { rows: [], rowCount: 0 };
        const existing = billingState.tenants.get(orgId) ?? {
          org_id: orgId,
          tier: "shared",
          db_binding: "HYPERDRIVE",
          plan: "free",
          plan_updated_at: new Date().toISOString(),
          stripe_customer_id: null,
          stripe_subscription_id: null,
          stripe_subscription_status: "none",
          last_stripe_event_created: 0,
          last_stripe_event_id: null,
        };
        existing.plan = String(params[1]);
        existing.plan_updated_at = new Date().toISOString();
        if (params[2]) existing.stripe_customer_id = String(params[2]);
        if (params[3]) existing.stripe_subscription_id = String(params[3]);
        existing.stripe_subscription_status = String(params[4] ?? "none");
        existing.last_stripe_event_created = Number(params[5] ?? 0);
        existing.last_stripe_event_id = params[6] ? String(params[6]) : existing.last_stripe_event_id;
        billingState.tenants.set(orgId, existing);
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO public.stripe_checkout_sessions")) {
        const [orgId, sessionId, targetPlan, createdBy] = params.map(String);
        if (tenantOrg !== orgId) throw new Error("RLS violation");
        const key = `${orgId}:${sessionId}`;
        if (!billingState.checkoutSessions.has(key)) {
          billingState.checkoutSessions.set(key, {
            org_id: orgId,
            session_id: sessionId,
            target_plan: targetPlan,
            created_by_user_id: createdBy,
            status: "open",
            stripe_subscription_id: null,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE public.stripe_checkout_sessions")) {
        const orgId = String(params[0] ?? "");
        const sessionId = String(params[1] ?? "");
        const subId = params[2] ? String(params[2]) : null;
        if (tenantOrg !== orgId) return { rows: [], rowCount: 0 };
        const row = billingState.checkoutSessions.get(`${orgId}:${sessionId}`);
        if (!row) return { rows: [], rowCount: 0 };
        row.status = "completed";
        if (subId) row.stripe_subscription_id = subId;
        return { rows: [{ target_plan: row.target_plan }], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO public.stripe_webhook_events")) {
        const orgId = String(params[0] ?? "");
        const eventId = String(params[1] ?? "");
        if (tenantOrg !== orgId) throw new Error("RLS violation");
        const key = `${orgId}:${eventId}`;
        if (billingState.webhookEvents.has(key)) return { rows: [], rowCount: 0 };
        billingState.webhookEvents.add(key);
        return { rows: [{ event_id: eventId }], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO public.order_imports")) {
        const orgId = String(params[0] ?? "");
        const importId = String(params[1] ?? "");
        const userId = String(params[2] ?? "");
        const totalRows = Number(params[3] ?? 0);
        const totalBatches = Number(params[4] ?? 1);
        billingState.imports.set(`${orgId}:${importId}`, {
          org_id: orgId,
          import_id: importId,
          user_id: userId,
          status: "queued",
          refused_reason: null,
          total_rows: totalRows,
          total_batches: totalBatches,
        });
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("INSERT INTO public.order_import_rows")) {
        const orgId = String(params[0] ?? "");
        const importId = String(params[1] ?? "");
        const rowNums = (params[2] as number[]) ?? [];
        const existing = billingState.importRows.get(`${orgId}:${importId}`) ?? [];
        for (const r of rowNums) {
          existing.push({ row_num: r, status: "pending", error_message: null });
        }
        billingState.importRows.set(`${orgId}:${importId}`, existing);
        return { rows: [], rowCount: rowNums.length };
      }

      if (normalized.startsWith("UPDATE public.order_imports SET status = 'refused'")) {
        const orgId = String(params[0] ?? "");
        const importId = String(params[1] ?? "");
        const userId = String(params[2] ?? "");
        const reason = String(params[3] ?? "");
        const rec = billingState.imports.get(`${orgId}:${importId}`);
        if (!rec || rec.user_id !== userId) return { rows: [], rowCount: 0 };
        rec.status = "refused";
        rec.refused_reason ??= reason;
        return { rows: [{ import_id: importId }], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE public.order_import_rows SET status = 'refused'")) {
        const orgId = String(params[0] ?? "");
        const importId = String(params[1] ?? "");
        const reason = String(params[2] ?? "");
        const rows = billingState.importRows.get(`${orgId}:${importId}`) ?? [];
        for (const r of rows) {
          if (r.status === "pending") {
            r.status = "refused";
            r.error_message ??= reason;
          }
        }
        return { rows: [], rowCount: rows.length };
      }

      if (normalized.includes("FROM public.order_imports WHERE org_id = $1 AND import_id = $2 AND user_id = $3")) {
        const orgId = String(params[0] ?? "");
        const importId = String(params[1] ?? "");
        const userId = String(params[2] ?? "");
        const rec = billingState.imports.get(`${orgId}:${importId}`);
        if (!rec || rec.user_id !== userId) return { rows: [], rowCount: 0 };
        return { rows: [{ import_id: rec.import_id, status: rec.status, refused_reason: rec.refused_reason }], rowCount: 1 };
      }

      if (normalized.includes("FROM public.order_imports WHERE org_id = $1 AND import_id = $2")) {
        const orgId = String(params[0] ?? "");
        const importId = String(params[1] ?? "");
        const rec = billingState.imports.get(`${orgId}:${importId}`);
        if (!rec) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              import_id: rec.import_id,
              org_id: rec.org_id,
              user_id: rec.user_id,
              status: rec.status,
              refused_reason: rec.refused_reason,
              total_rows: rec.total_rows,
              total_batches: rec.total_batches,
              created_at: new Date().toISOString(),
              finished_at: rec.status === "refused" ? new Date().toISOString() : null,
            },
          ],
          rowCount: 1,
        };
      }

      if (normalized.includes("FROM public.order_import_rows WHERE org_id = $1 AND import_id = $2")) {
        const orgId = String(params[0] ?? "");
        const importId = String(params[1] ?? "");
        const rows = billingState.importRows.get(`${orgId}:${importId}`) ?? [];
        if (normalized.includes("GROUP BY status")) {
          const counts = new Map<string, number>();
          for (const r of rows) counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
          return {
            rows: Array.from(counts.entries()).map(([status, cnt]) => ({ status, cnt })),
            rowCount: counts.size,
          };
        }
        return { rows: [], rowCount: 0 };
      }

      if (normalized.startsWith("INSERT INTO public.sales_reports")) {
        const orgId = String(params[0] ?? "");
        const reportId = String(params[1] ?? "");
        const userId = String(params[2] ?? "");
        if (!billingState.reports.has(`${orgId}:${reportId}`)) {
          billingState.reports.set(`${orgId}:${reportId}`, {
            org_id: orgId,
            report_id: reportId,
            user_id: userId,
            status: "running",
            current_step: "queued",
            refused_reason: null,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (normalized.startsWith("UPDATE public.sales_reports")) {
        const orgId = String(params[0] ?? "");
        const reportId = String(params[1] ?? "");
        const rec = billingState.reports.get(`${orgId}:${reportId}`);
        if (rec && normalized.includes("refused_reason")) {
          rec.status = String(params[2] ?? "refused");
          rec.refused_reason = params[3] ? String(params[3]) : null;
        }
        return { rows: [], rowCount: rec ? 1 : 0 };
      }

      return { rows: [], rowCount: 0 };
    }
  }

  return { Client: MockPgClient };
});

function createPkceChallenge(verifier: string): Promise<string> {
  return crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(verifier))
    .then((hash) =>
      btoa(String.fromCharCode(...new Uint8Array(hash)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, ""),
    );
}

function getCookieHeader(res: Response): string {
  return (res.headers.get("set-cookie") ?? "")
    .split(/,(?=\s*[^;=]+=[^;]+)/)
    .map((p) => p.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

async function signUpAndObtainMcpToken(params: {
  email: string;
  name: string;
  password: string;
  clientId: string;
  redirectUri: string;
  scope?: string;
}): Promise<{ token: string; userId: string; orgId: string }> {
  const signUpRes = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      Host: "localhost",
      Origin: "http://localhost",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      email: params.email,
      name: params.name,
      password: params.password,
    }),
  });
  expect(signUpRes.status).toBe(200);
  const cookies = getCookieHeader(signUpRes);

  const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = await createPkceChallenge(verifier);
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", params.clientId);
  authorizeUrl.searchParams.set("redirect_uri", params.redirectUri);
  authorizeUrl.searchParams.set("scope", params.scope ?? "openid profile email notes:read notes:write org:admin");
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authRes = await SELF.fetch(authorizeUrl.toString(), {
    headers: { Host: "localhost", Cookie: cookies },
    redirect: "manual",
  });
  const location = new URL(authRes.headers.get("location")!, "http://localhost");
  let codeUrl = location;

  if (location.pathname === "/consent") {
    const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: {
        Host: "localhost",
        Origin: "http://localhost",
        "Content-Type": "application/json",
        Cookie: cookies,
      },
      body: JSON.stringify({ accept: true, oauth_query: location.search.slice(1) }),
    });
    const consentJson = (await consentRes.json()) as { url?: string };
    codeUrl = new URL(consentJson.url!);
  }

  const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: codeUrl.searchParams.get("code")!,
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_verifier: verifier,
      resource: "http://localhost/mcp",
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };

  const userRow = await env.DB.prepare(
    `SELECT u.id AS userId, m.organizationId AS orgId
     FROM user u JOIN member m ON m.userId = u.id
     WHERE u.email = ? LIMIT 1`,
  )
    .bind(params.email)
    .first<{ userId: string; orgId: string }>();

  return {
    token: tokenJson.access_token,
    userId: userRow!.userId,
    orgId: userRow!.orgId,
  };
}

async function mintTokenForExistingUser(params: {
  email: string;
  password: string;
  orgId: string;
  clientId: string;
  redirectUri: string;
  scope: string;
}): Promise<string> {
  const signInRes = await SELF.fetch("http://localhost/api/auth/sign-in/email", {
    method: "POST",
    headers: {
      Host: "localhost",
      Origin: "http://localhost",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email: params.email, password: params.password }),
  });
  expect(signInRes.status).toBe(200);
  const cookies = getCookieHeader(signInRes);

  await SELF.fetch("http://localhost/api/auth/organization/set-active", {
    method: "POST",
    headers: {
      Host: "localhost",
      Origin: "http://localhost",
      "Content-Type": "application/json",
      Cookie: cookies,
    },
    body: JSON.stringify({ organizationId: params.orgId }),
  });

  const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const challenge = await createPkceChallenge(verifier);
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", params.clientId);
  authorizeUrl.searchParams.set("redirect_uri", params.redirectUri);
  authorizeUrl.searchParams.set("scope", params.scope);
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authRes = await SELF.fetch(authorizeUrl.toString(), {
    headers: { Host: "localhost", Cookie: cookies },
    redirect: "manual",
  });
  const location = new URL(authRes.headers.get("location")!, "http://localhost");
  let codeUrl = location;
  if (location.pathname === "/consent") {
    const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: {
        Host: "localhost",
        Origin: "http://localhost",
        "Content-Type": "application/json",
        Cookie: cookies,
      },
      body: JSON.stringify({ accept: true, oauth_query: location.search.slice(1) }),
    });
    const consentJson = (await consentRes.json()) as { url?: string };
    codeUrl = new URL(consentJson.url!);
  }

  const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: codeUrl.searchParams.get("code")!,
      client_id: params.clientId,
      redirect_uri: params.redirectUri,
      code_verifier: verifier,
      resource: "http://localhost/mcp",
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return tokenJson.access_token;
}

async function mcpPost(body: Record<string, unknown>, token?: string) {
  const res = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
      tools?: Array<{ name: string; _meta?: { ui?: { resourceUri?: string } } }>;
    };
  } = {};
  if (text.trim()) {
    try {
      data = JSON.parse(text);
    } catch {
      const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
      if (dataLine) data = JSON.parse(dataLine.slice(6));
    }
  }
  return { status: res.status, data };
}

async function signStripeWebhookHeader(rawBody: string, secret: string, ts = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `t=${ts},v1=${hex}`;
}

describe("Step 20 Billing, CompanyUsage Quota, Webhook Idempotency & Distribution Suite", () => {
  const webhookSecret = "whsec_test_local_secret_1234567890";

  beforeAll(async () => {
    const cleanedSql = initSql
      .replace(/^--.*$/gm, "")
      .replace(/\r?\n/g, " ")
      .trim();
    for (const stmt of cleanedSql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
  });

  beforeEach(() => {
    billingState.tenants.clear();
    billingState.checkoutSessions.clear();
    billingState.webhookEvents.clear();
    billingState.lookupMap.clear();
    billingState.imports.clear();
    billingState.importRows.clear();
    billingState.reports.clear();
    billingState.ordersCreated.length = 0;
  });

  it("1. Enforces non-admin upgrade refusal, Free quota cap, and PlanUsage UI widget via live MCP calls", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const dcrRes = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Step 20 Billing Test Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id: clientId } = (await dcrRes.json()) as { client_id: string };

    const ownerA = await signUpAndObtainMcpToken({
      email: "owner-a-bill@stockroom.pk",
      name: "Owner A",
      password: "Password12345!",
      clientId,
      redirectUri,
    });
    const memberSetup = await signUpAndObtainMcpToken({
      email: "member-a-bill@stockroom.pk",
      name: "Member A",
      password: "Password12345!",
      clientId,
      redirectUri,
    });
    await env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'member', datetime('now'))`,
    )
      .bind(`mem_${crypto.randomUUID().slice(0, 8)}`, ownerA.orgId, memberSetup.userId)
      .run();

    const memberReadWriteToken = await mintTokenForExistingUser({
      email: "member-a-bill@stockroom.pk",
      password: "Password12345!",
      orgId: ownerA.orgId,
      clientId,
      redirectUri,
      scope: "openid profile email notes:read notes:write",
    });
    const memberEvenWithAdminScope = await mintTokenForExistingUser({
      email: "member-a-bill@stockroom.pk",
      password: "Password12345!",
      orgId: ownerA.orgId,
      clientId,
      redirectUri,
      scope: "openid profile email notes:read notes:write org:admin",
    });

    // Non-admin member cannot call upgrade_plan (both missing scope -> 403 HTTP and DB role check -> 403 Forbidden).
    const noScopeUpgrade = await mcpPost(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "upgrade_plan", arguments: { plan: "pro" } } },
      memberReadWriteToken,
    );
    expect([403, 200]).toContain(noScopeUpgrade.status);
    if (noScopeUpgrade.status === 200) {
      expect(noScopeUpgrade.data.result?.isError).toBe(true);
    }

    const dbRoleUpgrade = await mcpPost(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "upgrade_plan", arguments: { plan: "pro" } } },
      memberEvenWithAdminScope,
    );
    expect(dbRoleUpgrade.status).toBe(200);
    expect(dbRoleUpgrade.data.result?.isError).toBe(true);
    expect(dbRoleUpgrade.data.result?.content?.[0]?.text).toContain("403 Forbidden");
    expect(dbRoleUpgrade.data.result?.structuredContent?.checkoutUrl).toBeUndefined();

    // get_my_plan exposes Free limit (100 units) and PlanUsage UI widget.
    const planRes = await mcpPost(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_my_plan", arguments: {} } },
      ownerA.token,
    );
    expect(planRes.data.result?.isError).not.toBe(true);
    expect(planRes.data.result?.structuredContent).toMatchObject({
      orgId: ownerA.orgId,
      plan: "free",
      used: 0,
      limit: BILLING_PLANS.free.monthlyLimit,
      remaining: BILLING_PLANS.free.monthlyLimit,
    });

    // Consume all 100 Free units via CompanyUsage DO, then next regular tool returns 429 Quota Exceeded while get_my_plan stays reachable.
    const routerEnv = env as unknown as TenantRouterEnv;
    const consumeAll = await checkAndConsumeOrgQuota({
      routerEnv,
      usageNamespace: env.COMPANY_USAGE,
      orgId: ownerA.orgId,
      cost: BILLING_PLANS.free.monthlyLimit,
    });
    expect(consumeAll.usage.allowed).toBe(true);

    const blockedCall = await mcpPost(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_orders", arguments: { limit: 2 } } },
      ownerA.token,
    );
    expect(blockedCall.data.result?.isError).toBe(true);
    expect(blockedCall.data.result?.content?.[0]?.text).toContain("429 Quota Exceeded");

    const planAfterLimit = await mcpPost(
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_my_plan", arguments: {} } },
      ownerA.token,
    );
    expect(planAfterLimit.data.result?.isError).not.toBe(true);
    expect(planAfterLimit.data.result?.structuredContent?.remaining).toBe(0);

    // Company B's quota is completely isolated from Company A exhausting 100/100.
    const ownerB = await signUpAndObtainMcpToken({
      email: "owner-b-bill@stockroom.pk",
      name: "Owner B",
      password: "Password12345!",
      clientId,
      redirectUri,
    });
    const planB = await mcpPost(
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "get_my_plan", arguments: {} } },
      ownerB.token,
    );
    expect(planB.data.result?.isError).not.toBe(true);
    expect(planB.data.result?.structuredContent).toMatchObject({
      orgId: ownerB.orgId,
      plan: "free",
      used: 0,
      remaining: BILLING_PLANS.free.monthlyLimit,
    });
  });

  it("2. Rejects tampered Stripe signatures, blocks cross-org Checkout hijack, enforces webhook idempotency & stale ordering, and caps 20 concurrent calls atomically", async () => {
    const routerEnv = env as unknown as TenantRouterEnv;
    const orgA = "org_bill_a";
    const orgB = "org_bill_b";
    const tenantA: TenantContext = {
      orgId: orgA,
      orgName: "Company A",
      userId: "usr_a",
      email: "a@stockroom.pk",
      role: "owner",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      requestId: "req_a",
    };

    const sessionRes = await createStripeCheckoutSessionForOrg({
      routerEnv,
      billingEnv: {
        STRIPE_SECRET_KEY: "sk_test_mock_key_only",
        STRIPE_PRICE_PRO: "price_test_pro",
        STRIPE_PRICE_TEAM: "price_test_team",
      },
      tenant: tenantA,
      targetPlan: "pro",
      origin: "http://localhost",
      fetcher: async () =>
        Response.json({
          id: "cs_test_org_a_only",
          url: "https://checkout.stripe.com/c/pay/cs_test_org_a_only",
        }),
    });
    expect(sessionRes.ok).toBe(true);

    // Tampered signature rejected by /webhooks/stripe (400).
    const badSigRes = await SELF.fetch("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "t=1700000000,v1=deadbeef" },
      body: JSON.stringify({ id: "evt_bad", type: "checkout.session.completed", created: 2000, data: { object: {} } }),
    });
    expect(badSigRes.status).toBe(400);

    // Cross-org hijack attempt: signed Stripe payload tampers metadata.orgId + client_reference_id to orgB,
    // while session id belongs to orgA -> lookup uses stored session -> ONLY orgA upgrades; orgB stays free!
    const checkoutPayload = JSON.stringify({
      id: "evt_checkout_1",
      type: "checkout.session.completed",
      created: 2000,
      data: {
        object: {
          id: "cs_test_org_a_only",
          customer: "cus_test_a",
          subscription: "sub_test_a",
          client_reference_id: orgB,
          metadata: { orgId: orgB, plan: "team" },
        },
      },
    });
    const validSig = await signStripeWebhookHeader(checkoutPayload, webhookSecret);

    const firstWebhook = await SELF.fetch("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": validSig },
      body: checkoutPayload,
    });
    expect(firstWebhook.status).toBe(200);
    expect(await firstWebhook.json()).toMatchObject({ received: true, status: "applied", orgId: orgA, plan: "pro" });

    expect((await getOrgPlanFromDb(routerEnv, orgA)).plan).toBe("pro");
    expect((await getOrgPlanFromDb(routerEnv, orgB)).plan).toBe("free");

    // Duplicate Stripe event (same evt_checkout_1) is idempotent.
    const dupWebhook = await SELF.fetch("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": validSig },
      body: checkoutPayload,
    });
    expect(dupWebhook.status).toBe(200);
    expect(await dupWebhook.json()).toMatchObject({ received: true, status: "duplicate", orgId: orgA });

    // Older out-of-order deletion event (created: 1500 < 2000) is ignored -> orgA stays on pro!
    const staleDeletePayload = JSON.stringify({
      id: "evt_old_cancel",
      type: "customer.subscription.deleted",
      created: 1500,
      data: { object: { id: "sub_test_a", customer: "cus_test_a" } },
    });
    const staleSig = await signStripeWebhookHeader(staleDeletePayload, webhookSecret);
    const staleRes = await SELF.fetch("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": staleSig },
      body: staleDeletePayload,
    });
    expect(staleRes.status).toBe(200);
    expect(await staleRes.json()).toMatchObject({ received: true, status: "stale_ignored", orgId: orgA, plan: "pro" });
    expect((await getOrgPlanFromDb(routerEnv, orgA)).plan).toBe("pro");

    // 20 concurrent calls on org_concurrent (5 remaining of 100 Free cap) -> DO allows exact 5, rejects 15 atomically.
    const concOrg = "org_concurrent_atomic";
    await checkAndConsumeOrgQuota({
      routerEnv,
      usageNamespace: env.COMPANY_USAGE,
      orgId: concOrg,
      cost: 95,
    });

    const burst = await Promise.all(
      Array.from({ length: 20 }, () =>
        checkAndConsumeOrgQuota({
          routerEnv,
          usageNamespace: env.COMPANY_USAGE,
          orgId: concOrg,
          cost: 1,
        }),
      ),
    );
    const allowedCount = burst.filter((r) => r.usage.allowed).length;
    const deniedCount = burst.filter((r) => !r.usage.allowed).length;
    expect(allowedCount).toBe(5);
    expect(deniedCount).toBe(15);

    const finalUsage = await getCompanyPlanAndUsage({
      routerEnv,
      usageNamespace: env.COMPANY_USAGE,
      orgId: concOrg,
    });
    expect(finalUsage.usage.used).toBe(100);
    expect(finalUsage.usage.remaining).toBe(0);
  });

  it("3. Subscription cancellation stops both queued bulk imports and durable sales report workflows mid-flight, and checks ChatGPT directory mode", async () => {
    const routerEnv = env as unknown as TenantRouterEnv;
    const orgId = "org_cancel_midflight";
    const userId = "usr_cancel_owner";

    // Seed member in D1 so Queue/Workflow runtime authority checks pass before checking plan status.
    await env.DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES (?, 'Cancel Owner', 'cancel@stockroom.pk', 1, datetime('now'), datetime('now'))`,
    ).bind(userId).run();
    await env.DB.prepare(
      `INSERT INTO organization (id, name, slug, createdAt)
       VALUES (?, 'Cancel Co', ?, datetime('now'))`,
    ).bind(orgId, `cancel-${orgId}`).run();
    await env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       VALUES (?, ?, ?, 'owner', datetime('now'))`,
    ).bind(`mem_${crypto.randomUUID().slice(0, 8)}`, orgId, userId).run();

    const tenant: TenantContext = {
      orgId,
      orgName: "Cancel Co",
      userId,
      email: "cancel@stockroom.pk",
      role: "owner",
      tier: "shared",
      dbBinding: "HYPERDRIVE",
      requestId: "req_cancel_1",
    };

    // Start on Pro via Checkout + webhook.
    const sess = await createStripeCheckoutSessionForOrg({
      routerEnv,
      billingEnv: { STRIPE_SECRET_KEY: "sk_test_mock_key", STRIPE_PRICE_PRO: "price_pro" },
      tenant,
      targetPlan: "pro",
      origin: "http://localhost",
      fetcher: async () =>
        Response.json({ id: "cs_cancel_mid", url: "https://checkout.stripe.com/c/pay/cs_cancel_mid" }),
    });
    expect(sess.ok).toBe(true);

    await processVerifiedStripeEvent({
      routerEnv,
      event: {
        id: "evt_upgrade_mid",
        type: "checkout.session.completed",
        created: 100,
        data: { object: { id: "cs_cancel_mid", subscription: "sub_cancel_mid", customer: "cus_mid" } },
      },
    });
    expect((await getOrgPlanFromDb(routerEnv, orgId)).plan).toBe("pro");

    // Enqueue bulk import while Pro -> message captures startedOnPlan: "pro".
    const capturedMsgs: Array<{ body: unknown }> = [];
    const queued = await enqueueOrderImport({
      queue: {
        send: async () => {},
        sendBatch: async (msgs: Array<{ body: unknown }>) => {
          for (const m of msgs) capturedMsgs.push({ body: m.body });
        },
      } as unknown as Queue,
      routerEnv,
      tenant,
      rows: [{ rowNum: 2, rawLine: "cust_1,2026-12-01,paid,prod_1,2" }],
    });
    expect(capturedMsgs).toHaveLength(1);

    // Start durable sales report workflow while on Pro (requireApproval: true pauses at manager approval),
    // then cancel subscription BEFORE approval/publish executes -> must terminate as refused!
    await using wfIntrospector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    await wfIntrospector.modifyAll(async (m) => {
      await m.disableSleeps();
    });
    const startedRpt = await startSalesReportJob({
      workflow: env.SALES_REPORT_WORKFLOW,
      routerEnv,
      tenant,
      fiscalYear: 2026,
      months: 12,
      requireApproval: true,
    });
    const wfInstances = await wfIntrospector.get();
    const wfInst = wfInstances[wfInstances.length - 1]!;
    await wfInst.waitForStepResult({ name: "compute-and-save-draft-report" });
    await new Promise((r) => setTimeout(r, 50));

    // Cancel subscription (created: 200 > 100) while import batch is queued and report awaits publish.
    const cancelOutcome = await processVerifiedStripeEvent({
      routerEnv,
      event: {
        id: "evt_cancel_mid",
        type: "customer.subscription.deleted",
        created: 200,
        data: { object: { id: "sub_cancel_mid", customer: "cus_mid" } },
      },
    });
    expect(cancelOutcome).toMatchObject({ status: "applied", plan: "free" });

    // Queued bulk import must now refuse cleanly without writing orders.
    const ackSpy = vi.fn();
    await worker.queue(
      {
        queue: "learn-mcp-step-20-order-imports",
        messages: [
          {
            id: "msg_cancel_mid",
            timestamp: new Date(),
            attempts: 1,
            body: capturedMsgs[0]!.body,
            ack: ackSpy,
            retry: vi.fn(),
          },
        ],
        ackAll: vi.fn(),
        retryAll: vi.fn(),
      } as unknown as MessageBatch<unknown>,
      env,
      createExecutionContext(),
    );
    expect(ackSpy).toHaveBeenCalledTimes(1);

    const impRec = billingState.imports.get(`${orgId}:${queued.importId}`);
    expect(impRec?.status).toBe("refused");
    expect(impRec?.refused_reason).toContain("Subscription cancelled");
    expect(billingState.ordersCreated).toHaveLength(0);

    // Deliver approval event to in-flight Workflow after subscription cancellation -> verify-authority-and-publish refuses!
    const liveHandle = await env.SALES_REPORT_WORKFLOW.get(startedRpt.reportId);
    await liveHandle.sendEvent({
      type: "report-approval",
      payload: {
        approved: true,
        approverUserId: userId,
        approverEmail: "cancel@stockroom.pk",
      },
    });
    await wfInst.waitForStatus("complete");
    const rec = billingState.reports.get(`${orgId}:${startedRpt.reportId}`);
    expect(rec?.status).toBe("refused");
    expect(rec?.refused_reason).toContain("Subscription cancelled");

    // ChatGPT Directory listing flag helper.
    expect(isChatGptDirectoryListing({ LISTING_MODE: "chatgpt_directory" })).toBe(true);
    expect(isChatGptDirectoryListing({ LISTING_MODE: "standard" })).toBe(false);
  });

  it("4. Hardens payment failure, old-subscription replacement, out-of-order retries, payload bounds, origin allowlist, DO quota validation, year-long report confirmation, and enterprise tier isolation", async () => {
    const routerEnv = env as unknown as TenantRouterEnv;
    const entOrg = "org_ent_billing";
    const sharedOrg = "org_shared_billing";

    billingState.tenants.set(entOrg, {
      org_id: entOrg,
      tier: "enterprise",
      db_binding: "HYPERDRIVE_ENTERPRISE",
      plan: "free",
      plan_updated_at: new Date().toISOString(),
      stripe_customer_id: null,
      stripe_subscription_id: null,
      stripe_subscription_status: "none",
      last_stripe_event_created: 0,
      last_stripe_event_id: null,
    });
    billingState.tenants.set(sharedOrg, {
      org_id: sharedOrg,
      tier: "shared",
      db_binding: "HYPERDRIVE",
      plan: "free",
      plan_updated_at: new Date().toISOString(),
      stripe_customer_id: null,
      stripe_subscription_id: null,
      stripe_subscription_status: "none",
      last_stripe_event_created: 0,
      last_stripe_event_id: null,
    });

    const entTenant: TenantContext = {
      orgId: entOrg,
      orgName: "Enterprise Billing Co",
      userId: "usr_ent_1",
      email: "owner@ent.pk",
      role: "owner",
      tier: "enterprise",
      dbBinding: "HYPERDRIVE_ENTERPRISE",
      requestId: "req_ent_1",
    };

    // Untrusted Checkout redirect origin is rejected; trusted origin sends Idempotency-Key.
    expect(resolveTrustedBillingOrigin("https://evil.example.com", {})).toBeNull();
    const badOriginRes = await createStripeCheckoutSessionForOrg({
      routerEnv,
      billingEnv: { STRIPE_SECRET_KEY: "sk_test_mock", STRIPE_PRICE_PRO: "price_pro" },
      tenant: entTenant,
      targetPlan: "pro",
      origin: "https://evil.example.com",
    });
    expect(badOriginRes).toMatchObject({ ok: false, code: "invalid_origin" });

    let capturedIdempotencyKey = "";
    const sessPro = await createStripeCheckoutSessionForOrg({
      routerEnv,
      billingEnv: { STRIPE_SECRET_KEY: "sk_test_mock", STRIPE_PRICE_PRO: "price_pro" },
      tenant: entTenant,
      targetPlan: "pro",
      origin: "http://localhost",
      idempotencyBucket: "bucket_1",
      fetcher: async (_url, init) => {
        capturedIdempotencyKey = new Headers(init?.headers).get("Idempotency-Key") ?? "";
        return Response.json({ id: "cs_ent_pro_1", url: "https://checkout.stripe.com/c/pay/cs_ent_pro_1" });
      },
    });
    expect(sessPro.ok).toBe(true);
    expect(capturedIdempotencyKey).toBe(`checkout:${entOrg}:pro:bucket_1`);

    // Unpaid async checkout.session.completed must NOT grant Pro until async_payment_succeeded arrives.
    const unpaidCheckout = await processVerifiedStripeEvent({
      routerEnv,
      event: {
        id: "evt_unpaid_1",
        type: "checkout.session.completed",
        created: 1000,
        data: {
          object: {
            id: "cs_ent_pro_1",
            mode: "subscription",
            payment_status: "unpaid",
            subscription: "sub_ent_1",
            customer: "cus_ent_1",
          },
        },
      },
    });
    expect(unpaidCheckout.status).toBe("awaiting_payment");
    expect((await getOrgPlanFromDb(routerEnv, entOrg)).plan).toBe("free");

    const asyncPaid = await processVerifiedStripeEvent({
      routerEnv,
      event: {
        id: "evt_async_paid_1",
        type: "checkout.session.async_payment_succeeded",
        created: 1010,
        data: {
          object: {
            id: "cs_ent_pro_1",
            mode: "subscription",
            payment_status: "paid",
            subscription: "sub_ent_1",
            customer: "cus_ent_1",
          },
        },
      },
    });
    expect(asyncPaid).toMatchObject({ status: "applied", orgId: entOrg, plan: "pro" });
    expect((await getOrgPlanFromDb(routerEnv, sharedOrg)).plan).toBe("free");

    // Failed subscription payment (past_due) must NOT retain Pro access.
    const pastDue = await processVerifiedStripeEvent({
      routerEnv,
      event: {
        id: "evt_past_due_1",
        type: "customer.subscription.updated",
        created: 1020,
        data: {
          object: {
            id: "sub_ent_1",
            status: "past_due",
            customer: "cus_ent_1",
            metadata: { plan: "pro" },
          },
        },
      },
    });
    expect(pastDue).toMatchObject({ status: "applied", orgId: entOrg, plan: "free" });

    // Upgrade to Team via replacement Checkout session sub_ent_2, then cancel OLD sub_ent_1 -> must NOT downgrade sub_ent_2!
    await createStripeCheckoutSessionForOrg({
      routerEnv,
      billingEnv: { STRIPE_SECRET_KEY: "sk_test_mock", STRIPE_PRICE_TEAM: "price_team" },
      tenant: entTenant,
      targetPlan: "team",
      origin: "http://localhost",
      idempotencyBucket: "bucket_2",
      fetcher: async () =>
        Response.json({ id: "cs_ent_team_2", url: "https://checkout.stripe.com/c/pay/cs_ent_team_2" }),
    });
    await processVerifiedStripeEvent({
      routerEnv,
      event: {
        id: "evt_team_2",
        type: "checkout.session.completed",
        created: 1030,
        data: {
          object: {
            id: "cs_ent_team_2",
            mode: "subscription",
            payment_status: "paid",
            subscription: "sub_ent_2",
            customer: "cus_ent_1",
          },
        },
      },
    });
    expect((await getOrgPlanFromDb(routerEnv, entOrg)).plan).toBe("team");

    const oldSubCanceled = await processVerifiedStripeEvent({
      routerEnv,
      event: {
        id: "evt_old_sub_del",
        type: "customer.subscription.deleted",
        created: 1040,
        data: { object: { id: "sub_ent_1", customer: "cus_ent_1" } },
      },
    });
    expect(oldSubCanceled).toMatchObject({ status: "stale_subscription_ignored", orgId: entOrg, plan: "team" });
    expect((await getOrgPlanFromDb(routerEnv, entOrg)).plan).toBe("team");

    // Out-of-order unknown subscription returns HTTP 503 with Retry-After; oversized webhook returns 413; malformed signed envelope returns 400.
    const unknownSubBody = JSON.stringify({
      id: "evt_out_of_order",
      type: "customer.subscription.updated",
      created: 1050,
      data: { object: { id: "sub_never_mapped_yet", status: "active" } },
    });
    const unknownSubRes = await SELF.fetch("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "stripe-signature": await signStripeWebhookHeader(unknownSubBody, webhookSecret),
      },
      body: unknownSubBody,
    });
    expect(unknownSubRes.status).toBe(503);
    expect(unknownSubRes.headers.get("retry-after")).toBe("5");

    const malformedBody = JSON.stringify({ hello: "not-a-stripe-event" });
    const malformedRes = await SELF.fetch("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "stripe-signature": await signStripeWebhookHeader(malformedBody, webhookSecret),
      },
      body: malformedBody,
    });
    expect(malformedRes.status).toBe(400);

    const hugeBody = "x".repeat(270_000);
    const hugeRes = await SELF.fetch("http://localhost/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": "t=1,v1=aa" },
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(413);

    // CompanyUsage DO fails closed cleanly for non-positive / fractional / malformed quota inputs.
    const doStub = getCompanyUsageStub(env.COMPANY_USAGE, entOrg);
    expect((await doStub.checkAndConsume(100, 0)).allowed).toBe(false);
    expect((await doStub.checkAndConsume(100, -5)).allowed).toBe(false);
    expect((await doStub.checkAndConsume(100, 1, "not-a-month")).allowed).toBe(false);

    // Year-long (12-month) report requires sealed requestState cost confirmation stating units + % on both report entry points.
    const dcrRes = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Year-Long Confirm Client",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id: yrClientId } = (await dcrRes.json()) as { client_id: string };
    const yrOwner = await signUpAndObtainMcpToken({
      email: "yearlong-confirm@stockroom.pk",
      name: "Year Confirm",
      password: "Password12345!",
      clientId: yrClientId,
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
    });

    for (const toolName of ["start_sales_report", "generate_sales_report"] as const) {
      const challenge = await mcpPost(
        { jsonrpc: "2.0", id: 901, method: "tools/call", params: { name: toolName, arguments: { fiscalYear: 2026, months: 12 } } },
        yrOwner.token,
      );
      expect(challenge.data.result?.structuredContent?.requiresConfirmation).toBe(true);
      expect(challenge.data.result?.content?.[0]?.text).toContain("5 units (5% of your Free plan's 100-unit monthly limit)");
    }
  });
});
