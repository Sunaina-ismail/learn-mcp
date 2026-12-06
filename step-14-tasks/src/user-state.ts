import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 20;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFT_STORAGE_KEY = "draft";
const RATE_LIMIT_STORAGE_KEY = "write_rate_limit_timestamps";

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

  override async alarm(): Promise<void> {
    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
  }
}
