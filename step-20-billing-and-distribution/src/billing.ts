import * as z from "zod";
import { emitStructuredAuditLog, serviceActorForOrg } from "./audit";
import {
  lookupOrgForStripeWebhook,
  runInSharedTenantDb,
  type TenantRouterEnv,
} from "./router";
import type { TenantContext } from "./tenant";
import { getCompanyUsageStub, type CompanyUsage } from "./user-state";

export type BillingPlanId = "free" | "pro" | "team";

export interface PlanDefinition {
  id: BillingPlanId;
  name: string;
  monthlyPriceUsd: number;
  monthlyLimit: number;
  description: string;
}

export const BILLING_PLANS: Record<BillingPlanId, PlanDefinition> = {
  free: {
    id: "free",
    name: "Free",
    monthlyPriceUsd: 0,
    monthlyLimit: 100,
    description: "100 monthly tool quota units across orders, charts, and policy search.",
  },
  pro: {
    id: "pro",
    name: "Pro",
    monthlyPriceUsd: 29,
    monthlyLimit: 1000,
    description: "1,000 monthly tool quota units, scheduled sales reports, and bulk imports.",
  },
  team: {
    id: "team",
    name: "Team",
    monthlyPriceUsd: 99,
    monthlyLimit: 10000,
    description: "10,000 monthly tool quota units for multi-rep operations and dedicated reporting.",
  },
};

export interface BillingEnvConfig {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
  LISTING_MODE?: string;
  ALLOWED_BILLING_ORIGIN?: string;
}

export const MAX_STRIPE_WEBHOOK_BODY_BYTES = 262_144;

const DEFAULT_CANONICAL_ORIGIN = "https://learn-mcp-step-20.sunaina-stockroom-mcp.workers.dev";

export function isChatGptDirectoryListing(envCfg: BillingEnvConfig): boolean {
  return envCfg.LISTING_MODE?.trim().toLowerCase() === "chatgpt_directory";
}

/**
 * Resolves a validated public origin for Stripe Checkout success/cancel URLs so
 * an unexpected Host/resource header cannot hijack Checkout redirects.
 */
export function resolveTrustedBillingOrigin(
  candidateOrigin: string | undefined,
  billingEnv: BillingEnvConfig,
): string | null {
  const allowed = new Set<string>([DEFAULT_CANONICAL_ORIGIN]);
  const configured = billingEnv.ALLOWED_BILLING_ORIGIN?.trim();
  if (configured) {
    for (const part of configured.split(",")) {
      const trimmed = part.trim().replace(/\/+$/, "");
      if (trimmed) allowed.add(trimmed);
    }
  }

  const raw = (candidateOrigin ?? "").trim().replace(/\/+$/, "");
  if (!raw) return DEFAULT_CANONICAL_ORIGIN;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  const normalized = parsed.origin;
  if (allowed.has(normalized)) return normalized;
  if (
    (parsed.protocol === "http:" || parsed.protocol === "https:") &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  ) {
    return normalized;
  }
  return null;
}

export const StripeWebhookEventSchema = z.object({
  id: z.string().trim().min(1).max(200),
  type: z.string().trim().min(1).max(120),
  created: z.number().finite().nonnegative(),
  data: z.object({
    object: z.record(z.string(), z.unknown()),
  }),
});

export type StripeWebhookEvent = z.infer<typeof StripeWebhookEventSchema>;

export function parseAndValidateStripeEvent(
  rawBody: string,
): { ok: true; event: StripeWebhookEvent } | { ok: false; error: string } {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return { ok: false, error: "Invalid webhook JSON body." };
  }

  const validated = StripeWebhookEventSchema.safeParse(parsedJson);
  if (!validated.success) {
    return { ok: false, error: "Malformed Stripe event envelope." };
  }
  return { ok: true, event: validated.data };
}

export async function getOrgPlanFromDb(
  routerEnv: TenantRouterEnv,
  orgId: string,
): Promise<{
  plan: BillingPlanId;
  planUpdatedAt: string | null;
  stripeSubscriptionId: string | null;
  stripeSubscriptionStatus: string;
}> {
  return runInSharedTenantDb(routerEnv, orgId, async (db) => {
    await db.query(
      `INSERT INTO public.tenants (org_id, tier, db_binding, plan)
       VALUES ($1, 'shared', 'HYPERDRIVE', 'free')
       ON CONFLICT (org_id) DO NOTHING`,
      [orgId],
    );
    const res = await db.query<{
      plan: string;
      plan_updated_at: string | null;
      stripe_subscription_id: string | null;
      stripe_subscription_status?: string | null;
    }>(
      `SELECT plan, plan_updated_at::TEXT AS plan_updated_at, stripe_subscription_id, stripe_subscription_status
       FROM public.tenants
       WHERE org_id = $1
       LIMIT 1`,
      [orgId],
    );
    const rawPlan = res.rows[0]?.plan;
    const plan: BillingPlanId =
      rawPlan === "pro" || rawPlan === "team" ? rawPlan : "free";
    return {
      plan,
      planUpdatedAt: res.rows[0]?.plan_updated_at ?? null,
      stripeSubscriptionId: res.rows[0]?.stripe_subscription_id ?? null,
      stripeSubscriptionStatus: res.rows[0]?.stripe_subscription_status ?? "none",
    };
  });
}

export async function checkAndConsumeOrgQuota(params: {
  routerEnv: TenantRouterEnv;
  usageNamespace: DurableObjectNamespace<CompanyUsage>;
  orgId: string;
  cost?: number;
  periodMonth?: string;
}) {
  const { plan } = await getOrgPlanFromDb(params.routerEnv, params.orgId);
  const planDef = BILLING_PLANS[plan];
  const stub = getCompanyUsageStub(params.usageNamespace, params.orgId);
  const usage = await stub.checkAndConsume(
    planDef.monthlyLimit,
    params.cost ?? 1,
    params.periodMonth,
  );
  return {
    plan,
    planDef,
    usage,
  };
}

export async function getCompanyPlanAndUsage(params: {
  routerEnv: TenantRouterEnv;
  usageNamespace: DurableObjectNamespace<CompanyUsage>;
  orgId: string;
  periodMonth?: string;
}) {
  const planRow = await getOrgPlanFromDb(params.routerEnv, params.orgId);
  const planDef = BILLING_PLANS[planRow.plan];
  const stub = getCompanyUsageStub(params.usageNamespace, params.orgId);
  const usage = await stub.getUsage(planDef.monthlyLimit, params.periodMonth);
  return {
    ...planRow,
    planDef,
    usage,
    availablePlans: Object.values(BILLING_PLANS),
  };
}

export async function createStripeCheckoutSessionForOrg(params: {
  routerEnv: TenantRouterEnv;
  billingEnv: BillingEnvConfig;
  tenant: TenantContext;
  targetPlan: "pro" | "team";
  origin: string;
  idempotencyBucket?: string;
  fetcher?: typeof fetch;
}): Promise<
  | { ok: true; sessionId: string; checkoutUrl: string; targetPlan: "pro" | "team" }
  | {
      ok: false;
      code: "forbidden" | "misconfigured" | "invalid_origin" | "stripe_error";
      message: string;
    }
> {
  if (params.tenant.role !== "owner" && params.tenant.role !== "admin") {
    return {
      ok: false,
      code: "forbidden",
      message: "403 Forbidden: Only company owners or admins can upgrade the billing plan.",
    };
  }

  const trustedOrigin = resolveTrustedBillingOrigin(params.origin, params.billingEnv);
  if (!trustedOrigin) {
    return {
      ok: false,
      code: "invalid_origin",
      message: "Checkout redirect origin is not on the allowed deployment origin list.",
    };
  }

  const secretKey = params.billingEnv.STRIPE_SECRET_KEY?.trim();
  const priceId =
    params.targetPlan === "team"
      ? params.billingEnv.STRIPE_PRICE_TEAM?.trim()
      : params.billingEnv.STRIPE_PRICE_PRO?.trim();

  if (!secretKey || !secretKey.startsWith("sk_test_") || !priceId) {
    return {
      ok: false,
      code: "misconfigured",
      message:
        "Stripe test-mode billing secrets (STRIPE_SECRET_KEY sk_test_... and plan Price IDs) are not configured.",
    };
  }

  const fetchImpl = params.fetcher ?? fetch;
  const form = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": priceId,
    "line_items[0][quantity]": "1",
    success_url: `${trustedOrigin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${trustedOrigin}/billing/cancel`,
    "subscription_data[metadata][plan]": params.targetPlan,
    client_reference_id: params.tenant.orgId,
  });

  // Deduplicate rapid retries within the same 60-second window per company/plan.
  const bucket = params.idempotencyBucket ?? String(Math.floor(Date.now() / 60_000));
  const idempotencyKey = `checkout:${params.tenant.orgId}:${params.targetPlan}:${bucket}`;

  const stripeRes = await fetchImpl("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": idempotencyKey,
    },
    body: form.toString(),
  });

  if (!stripeRes.ok) {
    const errText = await stripeRes.text();
    return {
      ok: false,
      code: "stripe_error",
      message: `Stripe Checkout session failed (${stripeRes.status}): ${errText.slice(0, 200)}`,
    };
  }

  const session = (await stripeRes.json()) as { id?: string; url?: string };
  if (!session.id || !session.url) {
    return {
      ok: false,
      code: "stripe_error",
      message: "Stripe Checkout response missing session id or url.",
    };
  }

  await runInSharedTenantDb(params.routerEnv, params.tenant.orgId, async (db) => {
    await db.query(
      `INSERT INTO public.stripe_checkout_sessions (org_id, session_id, target_plan, created_by_user_id, status)
       VALUES ($1, $2, $3, $4, 'open')
       ON CONFLICT (org_id, session_id) DO NOTHING`,
      [params.tenant.orgId, session.id, params.targetPlan, params.tenant.userId],
    );
    await db.query(
      `INSERT INTO public.stripe_session_lookup (lookup_key, org_id)
       VALUES ($1, $2)
       ON CONFLICT (lookup_key) DO NOTHING`,
      [`session:${session.id}`, params.tenant.orgId],
    );
  });

  return {
    ok: true,
    sessionId: session.id,
    checkoutUrl: session.url,
    targetPlan: params.targetPlan,
  };
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = aHex.trim().toLowerCase();
  const b = bHex.trim().toLowerCase();
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyStripeWebhookSignature(params: {
  rawBody: string;
  signatureHeader: string | null;
  webhookSecret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): Promise<boolean> {
  const header = params.signatureHeader?.trim();
  const secret = params.webhookSecret.trim();
  if (!header || !secret) return false;

  const parts = header.split(",").map((p) => p.trim());
  const tPart = parts.find((p) => p.startsWith("t="));
  const v1Parts = parts.filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  if (!tPart || v1Parts.length === 0) return false;

  const timestamp = Number(tPart.slice(2));
  if (!Number.isFinite(timestamp)) return false;

  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? 300;
  if (Math.abs(now - timestamp) > tolerance) return false;

  const signedPayload = `${timestamp}.${params.rawBody}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedPayload),
  );
  const expectedHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  return v1Parts.some((candidate) => timingSafeHexEqual(candidate, expectedHex));
}

/**
 * Strict allowlist: ONLY Stripe 'active' or 'trialing' subscriptions retain paid tiers.
 * Failed renewals ('past_due', 'unpaid', 'incomplete', 'incomplete_expired', 'paused', 'canceled')
 * drop back to 'free'.
 */
export function resolvePlanForSubscriptionStatus(
  subscriptionStatus: string,
  paidTier: "pro" | "team",
): BillingPlanId {
  if (subscriptionStatus === "active" || subscriptionStatus === "trialing") {
    return paidTier;
  }
  return "free";
}

function resolveWebhookLookup(event: StripeWebhookEvent):
  | { kind: "checkout"; lookupKey: string }
  | { kind: "subscription"; lookupKey: string; subId: string }
  | { kind: "ignored" } {
  const obj = event.data.object;
  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded" ||
    event.type === "checkout.session.async_payment_failed"
  ) {
    const sessionId = typeof obj.id === "string" ? obj.id : "";
    return sessionId ? { kind: "checkout", lookupKey: `session:${sessionId}` } : { kind: "ignored" };
  }

  if (
    event.type === "customer.subscription.updated" ||
    event.type === "customer.subscription.deleted"
  ) {
    const subId = typeof obj.id === "string" ? obj.id : "";
    return subId
      ? { kind: "subscription", lookupKey: `sub:${subId}`, subId }
      : { kind: "ignored" };
  }

  if (event.type === "invoice.payment_failed") {
    const subId = typeof obj.subscription === "string" ? obj.subscription : "";
    return subId
      ? { kind: "subscription", lookupKey: `sub:${subId}`, subId }
      : { kind: "ignored" };
  }

  return { kind: "ignored" };
}

export type WebhookProcessOutcome = {
  status:
    | "applied"
    | "awaiting_payment"
    | "duplicate"
    | "stale_ignored"
    | "stale_subscription_ignored"
    | "unknown_session"
    | "retry_unknown_subscription"
    | "ignored_event";
  orgId?: string;
  plan?: BillingPlanId;
};

export async function processVerifiedStripeEvent(params: {
  routerEnv: TenantRouterEnv;
  event: StripeWebhookEvent;
}): Promise<WebhookProcessOutcome> {
  const { event } = params;
  const obj = event.data.object;
  const lookup = resolveWebhookLookup(event);

  if (lookup.kind === "ignored") {
    return { status: "ignored_event" };
  }

  // Narrow lookup returns ONLY orgId from stored Checkout/subscription record — NEVER from Stripe metadata.
  const orgId = await lookupOrgForStripeWebhook(params.routerEnv, lookup.lookupKey);
  if (!orgId) {
    return lookup.kind === "subscription"
      ? { status: "retry_unknown_subscription" }
      : { status: "unknown_session" };
  }

  return runInSharedTenantDb(params.routerEnv, orgId, async (db) => {
    const dedupe = await db.query<{ event_id: string }>(
      `INSERT INTO public.stripe_webhook_events (org_id, event_id, event_type, event_created)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, event_id) DO NOTHING
       RETURNING event_id`,
      [orgId, event.id, event.type, event.created],
    );
    if (dedupe.rows.length === 0) {
      return { status: "duplicate", orgId };
    }

    const tenantRes = await db.query<{
      plan: string;
      stripe_subscription_id: string | null;
      stripe_subscription_status?: string | null;
      last_stripe_event_created: string | number;
    }>(
      `SELECT plan, stripe_subscription_id, stripe_subscription_status, last_stripe_event_created
       FROM public.tenants
       WHERE org_id = $1
       LIMIT 1`,
      [orgId],
    );

    const row = tenantRes.rows[0];
    const currentPlan: BillingPlanId =
      row?.plan === "pro" || row?.plan === "team" ? row.plan : "free";
    const activeSubId = row?.stripe_subscription_id ?? null;
    const activeSubStatus = row?.stripe_subscription_status ?? "none";
    const prevCreated = Number(row?.last_stripe_event_created ?? 0);

    // Protect replacement upgrades: deleting or updating an old subscription must never alter a newer active one.
    if (lookup.kind === "subscription" && activeSubId && activeSubId !== lookup.subId) {
      return {
        status: "stale_subscription_ignored",
        orgId,
        plan: currentPlan,
      };
    }

    if (event.created < prevCreated) {
      return { status: "stale_ignored", orgId, plan: currentPlan };
    }

    const customerId = typeof obj.customer === "string" ? obj.customer : null;
    let nextPlan: BillingPlanId = currentPlan;
    let nextSubId: string | null =
      lookup.kind === "subscription"
        ? lookup.subId
        : typeof obj.subscription === "string"
          ? obj.subscription
          : null;
    let nextSubStatus = activeSubStatus;

    if (
      event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded" ||
      event.type === "checkout.session.async_payment_failed"
    ) {
      const sessionId = String(obj.id);
      const mode = typeof obj.mode === "string" ? obj.mode : "subscription";
      const paymentStatus = typeof obj.payment_status === "string" ? obj.payment_status : "paid";

      if (mode !== "subscription" || !nextSubId) {
        return { status: "unknown_session", orgId, plan: currentPlan };
      }

      if (
        event.created === prevCreated &&
        activeSubId === nextSubId &&
        (activeSubStatus === "canceled" || activeSubStatus === "unpaid" || activeSubStatus === "past_due")
      ) {
        return { status: "stale_ignored", orgId, plan: currentPlan };
      }

      await db.query(
        `INSERT INTO public.stripe_session_lookup (lookup_key, org_id)
         VALUES ($1, $2)
         ON CONFLICT (lookup_key) DO NOTHING`,
        [`sub:${nextSubId}`, orgId],
      );

      if (event.type === "checkout.session.async_payment_failed") {
        await db.query(
          `UPDATE public.stripe_checkout_sessions
           SET status = 'payment_failed',
               stripe_subscription_id = COALESCE($3, stripe_subscription_id),
               updated_at = NOW()
           WHERE org_id = $1 AND session_id = $2`,
          [orgId, sessionId, nextSubId],
        );
        nextPlan = "free";
        nextSubStatus = "unpaid";
      } else if (
        event.type === "checkout.session.completed" &&
        paymentStatus !== "paid" &&
        paymentStatus !== "no_payment_required"
      ) {
        await db.query(
          `UPDATE public.stripe_checkout_sessions
           SET status = 'awaiting_payment',
               stripe_subscription_id = COALESCE($3, stripe_subscription_id),
               updated_at = NOW()
           WHERE org_id = $1 AND session_id = $2`,
          [orgId, sessionId, nextSubId],
        );
        return { status: "awaiting_payment", orgId, plan: currentPlan };
      } else {
        const sessRes = await db.query<{ target_plan: string }>(
          `UPDATE public.stripe_checkout_sessions
           SET status = 'completed',
               stripe_subscription_id = COALESCE($3, stripe_subscription_id),
               updated_at = NOW()
           WHERE org_id = $1 AND session_id = $2
           RETURNING target_plan`,
          [orgId, sessionId, nextSubId],
        );
        if (sessRes.rows.length === 0) {
          return { status: "unknown_session", orgId, plan: currentPlan };
        }
        nextPlan = sessRes.rows[0]!.target_plan === "team" ? "team" : "pro";
        nextSubStatus = "active";
      }
    } else if (event.type === "customer.subscription.deleted") {
      nextPlan = "free";
      nextSubStatus = "canceled";
    } else if (event.type === "invoice.payment_failed") {
      nextPlan = "free";
      nextSubStatus = "past_due";
    } else if (event.type === "customer.subscription.updated") {
      const subStatus = typeof obj.status === "string" ? obj.status : "unknown";
      const meta = (obj.metadata ?? {}) as Record<string, unknown>;
      const paidTier: "pro" | "team" =
        meta.plan === "team" || currentPlan === "team" ? "team" : "pro";
      nextPlan = resolvePlanForSubscriptionStatus(subStatus, paidTier);
      nextSubStatus = subStatus;
    }

    await db.query(
      `UPDATE public.tenants
       SET plan = $2,
           plan_updated_at = NOW(),
           stripe_customer_id = COALESCE($3, stripe_customer_id),
           stripe_subscription_id = COALESCE($4, stripe_subscription_id),
           stripe_subscription_status = $5,
           last_stripe_event_created = $6,
           last_stripe_event_id = $7
       WHERE org_id = $1`,
      [orgId, nextPlan, customerId, nextSubId, nextSubStatus, event.created, event.id],
    );

    emitStructuredAuditLog({
      actor: serviceActorForOrg(orgId, "service:stripe-webhook"),
      tool: "stripe_webhook",
      outcome: "service_run",
      reasonCode: `${event.type}:${nextPlan}:${nextSubStatus}`,
      durationMs: 0,
    });

    return { status: "applied", orgId, plan: nextPlan };
  });
}
