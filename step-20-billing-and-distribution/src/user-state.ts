import { DurableObject } from "cloudflare:workers";
import { emitStructuredAuditLog, serviceActorForOrg } from "./audit";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const READ_RATE_LIMIT_MAX = 120;
export const READ_RATE_LIMIT_WINDOW_MS = 60_000;
export const EMBEDDING_RATE_LIMIT_MAX = 30;
export const EMBEDDING_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFT_STORAGE_KEY = "draft";
const RATE_LIMIT_STORAGE_KEY = "write_rate_limit_timestamps";
const READ_RATE_LIMIT_STORAGE_KEY = "read_rate_limit_timestamps";
const EMBEDDING_RATE_LIMIT_STORAGE_KEY = "embedding_rate_limit_timestamps";
const EVENT_SUBSCRIPTIONS_STORAGE_KEY = "event_subscriptions";
const LAST_THRESHOLD_STORAGE_KEY = "last_threshold_reached";

export type StockroomEventName = "order.created" | "sales.threshold_reached";

export interface UserEventSubscription {
  id: string;
  orgId: string;
  userId: string;
  eventName: StockroomEventName;
  canonicalArgs: string;
  deliveryUrl: string;
  secret: string;
  createdAt: string;
  refreshBefore: string | null;
  ttlMs: number | null;
  lastCursor: string | null;
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: string | null;
}

export interface ThresholdReachedRecord {
  orgId: string;
  month: string;
  thresholdUsd: number;
  monthlyTotalUsd: number;
  eventId: string;
  notifiedAt: string;
}

export interface DraftOrderItem {
  productId: string;
  quantity: number;
}

export interface DraftOrderState {
  orgId: string;
  userId: string;
  customerId?: string;
  orderDate?: string;
  status: "pending" | "paid";
  items: DraftOrderItem[];
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  used: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAtIso: string;
}

/**
 * Resolves a verified user's Durable Object name strictly from Step 07 TenantContext:
 * `org:<orgId>:user:<userId>`. Never accepts tenant or user IDs from tool input.
 */
export function getUserStateObjectName(
  tenant: Pick<TenantContext, "orgId" | "userId">,
): string {
  return tenantObjectName(tenant, "user", tenant.userId);
}

/**
 * Returns the strongly consistent UserState Durable Object stub for the signed-in user.
 */
export function getUserStateStub(
  binding: DurableObjectNamespace<UserState>,
  tenant: Pick<TenantContext, "orgId" | "userId">,
): DurableObjectStub<UserState> {
  const name = getUserStateObjectName(tenant);
  const id = binding.idFromName(name);
  return binding.get(id);
}

export function formatRateLimitError(
  toolName: string,
  status: RateLimitCheckResult,
): string {
  return `429 Too Many Requests: Rate limit exceeded for "${toolName}" (${status.used}/${status.limit} write-tool calls used in the last 60 seconds). Wait ${status.retryAfterSeconds} second(s) and try again after ${status.resetAtIso}.`;
}

/**
 * Per-user strongly consistent state container:
 * - Multi-call draft order storage with automatic 24-hour idle expiration via DO Alarm
 * - Sliding-window per-user rate limit (max 20 write-tool calls per 60 seconds)
 */
export class UserState extends DurableObject<Env> {
  async checkAndConsumeWriteRateLimit(
    nowMs = Date.now(),
  ): Promise<RateLimitCheckResult> {
    const stored =
      (await this.ctx.storage.get<number[]>(RATE_LIMIT_STORAGE_KEY)) ?? [];
    const recent = stored.filter(
      (ts) => nowMs - ts < WRITE_RATE_LIMIT_WINDOW_MS,
    );

    if (recent.length >= WRITE_RATE_LIMIT_MAX) {
      const oldest = recent[0]!;
      const resetAtMs = oldest + WRITE_RATE_LIMIT_WINDOW_MS;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((resetAtMs - nowMs) / 1000),
      );
      if (recent.length !== stored.length) {
        await this.ctx.storage.put(RATE_LIMIT_STORAGE_KEY, recent);
      }
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT_MAX,
        used: recent.length,
        remaining: 0,
        retryAfterSeconds,
        resetAtIso: new Date(resetAtMs).toISOString(),
      };
    }

    const updated = [...recent, nowMs];
    await this.ctx.storage.put(RATE_LIMIT_STORAGE_KEY, updated);
    const oldest = updated[0] ?? nowMs;
    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT_MAX,
      used: updated.length,
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - updated.length),
      retryAfterSeconds: 0,
      resetAtIso: new Date(oldest + WRITE_RATE_LIMIT_WINDOW_MS).toISOString(),
    };
  }

  private async checkAndConsumeSlidingWindow(
    storageKey: string,
    maxCalls: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<RateLimitCheckResult> {
    const stored = (await this.ctx.storage.get<number[]>(storageKey)) ?? [];
    const recent = stored.filter((ts) => nowMs - ts < windowMs);

    if (recent.length >= maxCalls) {
      const oldest = recent[0]!;
      const resetAtMs = oldest + windowMs;
      if (recent.length !== stored.length) {
        await this.ctx.storage.put(storageKey, recent);
      }
      return {
        allowed: false,
        limit: maxCalls,
        used: recent.length,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
        resetAtIso: new Date(resetAtMs).toISOString(),
      };
    }

    const updated = [...recent, nowMs];
    await this.ctx.storage.put(storageKey, updated);
    const oldest = updated[0] ?? nowMs;
    return {
      allowed: true,
      limit: maxCalls,
      used: updated.length,
      remaining: Math.max(0, maxCalls - updated.length),
      retryAfterSeconds: 0,
      resetAtIso: new Date(oldest + windowMs).toISOString(),
    };
  }

  async checkAndConsumeReadRateLimit(
    nowMs = Date.now(),
  ): Promise<RateLimitCheckResult> {
    return this.checkAndConsumeSlidingWindow(
      READ_RATE_LIMIT_STORAGE_KEY,
      READ_RATE_LIMIT_MAX,
      READ_RATE_LIMIT_WINDOW_MS,
      nowMs,
    );
  }

  async checkAndConsumeEmbeddingRateLimit(
    nowMs = Date.now(),
  ): Promise<RateLimitCheckResult> {
    return this.checkAndConsumeSlidingWindow(
      EMBEDDING_RATE_LIMIT_STORAGE_KEY,
      EMBEDDING_RATE_LIMIT_MAX,
      EMBEDDING_RATE_LIMIT_WINDOW_MS,
      nowMs,
    );
  }

  async getWriteRateLimitStatus(
    nowMs = Date.now(),
  ): Promise<RateLimitCheckResult> {
    const stored =
      (await this.ctx.storage.get<number[]>(RATE_LIMIT_STORAGE_KEY)) ?? [];
    const recent = stored.filter(
      (ts) => nowMs - ts < WRITE_RATE_LIMIT_WINDOW_MS,
    );
    const oldest = recent[0] ?? nowMs;
    const resetAtMs = oldest + WRITE_RATE_LIMIT_WINDOW_MS;
    const allowed = recent.length < WRITE_RATE_LIMIT_MAX;
    return {
      allowed,
      limit: WRITE_RATE_LIMIT_MAX,
      used: recent.length,
      remaining: Math.max(0, WRITE_RATE_LIMIT_MAX - recent.length),
      retryAfterSeconds: allowed
        ? 0
        : Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)),
      resetAtIso: new Date(resetAtMs).toISOString(),
    };
  }

  async getDraft(nowMs = Date.now()): Promise<DraftOrderState | null> {
    const draft = await this.ctx.storage.get<DraftOrderState>(DRAFT_STORAGE_KEY);
    if (!draft) {
      return null;
    }
    if (nowMs >= draft.expiresAt) {
      await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
      await this.ctx.storage.deleteAlarm();
      return null;
    }
    return draft;
  }

  async addToDraft(
    patch: {
      orgId: string;
      userId: string;
      customerId?: string;
      orderDate?: string;
      status?: "pending" | "paid";
      items?: DraftOrderItem[];
    },
    nowMs = Date.now(),
  ): Promise<
    { ok: true; draft: DraftOrderState } | { ok: false; error: string }
  > {
    const existing = await this.getDraft(nowMs);
    const mergedItems = existing
      ? existing.items.map((item) => ({ ...item }))
      : [];

    for (const incoming of patch.items ?? []) {
      const idx = mergedItems.findIndex(
        (item) => item.productId === incoming.productId,
      );
      if (idx >= 0) {
        const nextQty = mergedItems[idx]!.quantity + incoming.quantity;
        if (nextQty > 10_000) {
          return {
            ok: false,
            error: `Quantity for product "${incoming.productId}" would exceed 10,000 units.`,
          };
        }
        mergedItems[idx] = {
          productId: incoming.productId,
          quantity: nextQty,
        };
      } else {
        mergedItems.push({
          productId: incoming.productId,
          quantity: incoming.quantity,
        });
      }
    }

    if (mergedItems.length > 20) {
      return {
        ok: false,
        error: "Draft orders can hold at most 20 unique line items.",
      };
    }

    const nextDraft: DraftOrderState = {
      orgId: patch.orgId,
      userId: patch.userId,
      customerId: patch.customerId ?? existing?.customerId,
      orderDate: patch.orderDate ?? existing?.orderDate,
      status: patch.status ?? existing?.status ?? "pending",
      items: mergedItems,
      createdAt: existing?.createdAt ?? nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + DRAFT_IDLE_TTL_MS,
    };

    if (
      !nextDraft.customerId &&
      !nextDraft.orderDate &&
      patch.status === undefined &&
      nextDraft.items.length === 0
    ) {
      return {
        ok: false,
        error:
          "Provide at least one field to save in the draft: customerId, orderDate, status, or items.",
      };
    }

    await this.ctx.storage.put(DRAFT_STORAGE_KEY, nextDraft);
    await this.ctx.storage.setAlarm(nextDraft.expiresAt);
    return { ok: true, draft: nextDraft };
  }

  async clearDraft(): Promise<{ cleared: boolean; previousItemCount: number }> {
    const existing =
      await this.ctx.storage.get<DraftOrderState>(DRAFT_STORAGE_KEY);
    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
    await this.ctx.storage.deleteAlarm();
    return {
      cleared: Boolean(existing),
      previousItemCount: existing?.items.length ?? 0,
    };
  }

  async getAlarmTimestamp(): Promise<number | null> {
    return (await this.ctx.storage.getAlarm()) ?? null;
  }

  async listEventSubscriptions(): Promise<UserEventSubscription[]> {
    const subs =
      (await this.ctx.storage.get<UserEventSubscription[]>(
        EVENT_SUBSCRIPTIONS_STORAGE_KEY,
      )) ?? [];
    const now = Date.now();
    return subs.filter(
      (s) => !s.refreshBefore || Date.parse(s.refreshBefore) > now,
    );
  }

  async upsertEventSubscription(
    sub: UserEventSubscription,
  ): Promise<UserEventSubscription> {
    const existing = await this.listEventSubscriptions();
    const filtered = existing.filter((s) => s.id !== sub.id);
    const updated = [...filtered, sub];
    await this.ctx.storage.put(EVENT_SUBSCRIPTIONS_STORAGE_KEY, updated);
    return sub;
  }

  async removeEventSubscription(params: {
    deliveryUrl: string;
    eventName: StockroomEventName;
    canonicalArgs: string;
  }): Promise<boolean> {
    const existing = await this.listEventSubscriptions();
    const next = existing.filter(
      (s) =>
        !(
          s.deliveryUrl === params.deliveryUrl &&
          s.eventName === params.eventName &&
          s.canonicalArgs === params.canonicalArgs
        ),
    );
    if (next.length === existing.length) {
      return false;
    }
    await this.ctx.storage.put(EVENT_SUBSCRIPTIONS_STORAGE_KEY, next);
    return true;
  }

  async removeEventSubscriptionById(subId: string): Promise<void> {
    const existing = await this.listEventSubscriptions();
    const next = existing.filter((s) => s.id !== subId);
    if (next.length !== existing.length) {
      await this.ctx.storage.put(EVENT_SUBSCRIPTIONS_STORAGE_KEY, next);
    }
  }

  async recordWebhookDeliveryResult(
    subId: string,
    patch: {
      lastCursor?: string | null;
      active?: boolean;
      lastDeliveryAt?: string | null;
      lastError?: string | null;
    },
  ): Promise<void> {
    const existing = await this.listEventSubscriptions();
    let changed = false;
    const next = existing.map((s) => {
      if (s.id !== subId) return s;
      changed = true;
      return {
        ...s,
        ...(patch.lastCursor !== undefined ? { lastCursor: patch.lastCursor } : {}),
        ...(patch.active !== undefined ? { active: patch.active } : {}),
        ...(patch.lastDeliveryAt !== undefined
          ? { lastDeliveryAt: patch.lastDeliveryAt }
          : {}),
        ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
      };
    });
    if (changed) {
      await this.ctx.storage.put(EVENT_SUBSCRIPTIONS_STORAGE_KEY, next);
    }
  }

  async recordThresholdReached(
    entry: ThresholdReachedRecord,
  ): Promise<ThresholdReachedRecord> {
    await this.ctx.storage.put(LAST_THRESHOLD_STORAGE_KEY, entry);
    return entry;
  }

  async getLastThresholdReached(): Promise<ThresholdReachedRecord | null> {
    return (
      (await this.ctx.storage.get<ThresholdReachedRecord>(
        LAST_THRESHOLD_STORAGE_KEY,
      )) ?? null
    );
  }

  override async alarm(): Promise<void> {
    const expiredDraft = await this.ctx.storage.get<DraftOrderState>(DRAFT_STORAGE_KEY);
    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
    if (expiredDraft) {
      // Scheduled maintenance with no human caller runs under a least-privilege service identity.
      emitStructuredAuditLog({
        actor: serviceActorForOrg(expiredDraft.orgId, "service:draft-gc"),
        tool: "draft_ttl_alarm",
        outcome: "service_run",
        reasonCode: "draft_expired",
        durationMs: 0,
      });
    }
  }
}

export interface UsageConsumeResult {
  allowed: boolean;
  periodMonth: string;
  used: number;
  limit: number;
  remaining: number;
  cost: number;
}

export function getCompanyUsageObjectName(orgId: string): string {
  const clean = orgId.trim();
  if (!clean) {
    throw new Error("Missing orgId for CompanyUsage Durable Object.");
  }
  return `org:${clean}`;
}

export function getCompanyUsageStub(
  namespace: DurableObjectNamespace<CompanyUsage>,
  orgId: string,
): DurableObjectStub<CompanyUsage> {
  const objectName = getCompanyUsageObjectName(orgId);
  return namespace.get(namespace.idFromName(objectName));
}

/**
 * Per-company Durable Object keyed strictly by `org:<orgId>`.
 * Serializes monthly quota checks & increments so concurrent tool calls
 * cannot race past the company's plan limit.
 */
export class CompanyUsage extends DurableObject<Env> {
  private monthKey(periodMonth?: string): string {
    const month = periodMonth?.trim() || new Date().toISOString().slice(0, 7);
    return `usage:${month}`;
  }

  private validateQuotaInputs(
    limit: number,
    cost: number,
    periodMonth?: string,
  ): { ok: true; month: string } | { ok: false; month: string } {
    const month = periodMonth?.trim() || new Date().toISOString().slice(0, 7);
    if (
      !Number.isInteger(limit) ||
      limit <= 0 ||
      !Number.isInteger(cost) ||
      cost <= 0 ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)
    ) {
      return { ok: false, month };
    }
    return { ok: true, month };
  }

  async getUsage(limit: number, periodMonth?: string): Promise<UsageConsumeResult> {
    const check = this.validateQuotaInputs(limit, 1, periodMonth);
    if (!check.ok) {
      return {
        allowed: false,
        periodMonth: check.month,
        used: 0,
        limit: 0,
        remaining: 0,
        cost: 0,
      };
    }
    const used = Number((await this.ctx.storage.get<number>(this.monthKey(check.month))) ?? 0);
    return {
      allowed: used < limit,
      periodMonth: check.month,
      used,
      limit,
      remaining: Math.max(0, limit - used),
      cost: 0,
    };
  }

  async checkAndConsume(
    limit: number,
    cost = 1,
    periodMonth?: string,
  ): Promise<UsageConsumeResult> {
    const check = this.validateQuotaInputs(limit, cost, periodMonth);
    if (!check.ok) {
      return {
        allowed: false,
        periodMonth: check.month,
        used: 0,
        limit: 0,
        remaining: 0,
        cost,
      };
    }
    const month = check.month;
    const key = this.monthKey(month);
    const current = Number((await this.ctx.storage.get<number>(key)) ?? 0);
    if (current + cost > limit) {
      return {
        allowed: false,
        periodMonth: month,
        used: current,
        limit,
        remaining: Math.max(0, limit - current),
        cost,
      };
    }

    const next = current + cost;
    await this.ctx.storage.put(key, next);
    return {
      allowed: true,
      periodMonth: month,
      used: next,
      limit,
      remaining: Math.max(0, limit - next),
      cost,
    };
  }
}

