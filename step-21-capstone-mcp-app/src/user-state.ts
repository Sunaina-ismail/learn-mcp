import { DurableObject } from "cloudflare:workers";
import { emitStructuredAuditLog, serviceActorForOrg } from "./audit";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 25;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const READ_RATE_LIMIT_MAX = 120;
export const READ_RATE_LIMIT_WINDOW_MS = 60_000;
export const EMBEDDING_RATE_LIMIT_MAX = 30;
export const EMBEDDING_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

const DRAFT_STORAGE_KEY = "po_draft";
const WRITE_RATE_KEY = "write_rate_limit_timestamps";
const READ_RATE_KEY = "read_rate_limit_timestamps";
const EMBEDDING_RATE_KEY = "embedding_rate_limit_timestamps";

export interface DraftPoItem {
  productId: string;
  quantity: number;
}

export interface DraftPoState {
  orgId: string;
  userId: string;
  supplierId?: string;
  notes?: string;
  items: DraftPoItem[];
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

export function getUserStateObjectName(
  tenant: Pick<TenantContext, "orgId" | "userId">,
): string {
  return tenantObjectName(tenant, "user", tenant.userId);
}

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
  return `429 Too Many Requests: Rate limit exceeded for "${toolName}" (${status.used}/${status.limit} calls used in the last 60s). Wait ${status.retryAfterSeconds}s and retry after ${status.resetAtIso}.`;
}

/**
 * Per-user strongly consistent Durable Object (`org:<orgId>:user:<userId>`):
 * - Multi-turn Purchase Order draft state with 24h idle alarm expiration
 * - Sliding-window per-user rate limits (writes, reads, embeddings)
 */
export class UserState extends DurableObject<Env> {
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

  async checkAndConsumeWriteRateLimit(nowMs = Date.now()): Promise<RateLimitCheckResult> {
    return this.checkAndConsumeSlidingWindow(WRITE_RATE_KEY, WRITE_RATE_LIMIT_MAX, WRITE_RATE_LIMIT_WINDOW_MS, nowMs);
  }

  async checkAndConsumeReadRateLimit(nowMs = Date.now()): Promise<RateLimitCheckResult> {
    return this.checkAndConsumeSlidingWindow(READ_RATE_KEY, READ_RATE_LIMIT_MAX, READ_RATE_LIMIT_WINDOW_MS, nowMs);
  }

  async checkAndConsumeEmbeddingRateLimit(nowMs = Date.now()): Promise<RateLimitCheckResult> {
    return this.checkAndConsumeSlidingWindow(EMBEDDING_RATE_KEY, EMBEDDING_RATE_LIMIT_MAX, EMBEDDING_RATE_LIMIT_WINDOW_MS, nowMs);
  }

  async getDraft(nowMs = Date.now()): Promise<DraftPoState | null> {
    const draft = await this.ctx.storage.get<DraftPoState>(DRAFT_STORAGE_KEY);
    if (!draft) return null;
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
      supplierId?: string;
      notes?: string;
      items?: DraftPoItem[];
    },
    nowMs = Date.now(),
  ): Promise<{ ok: true; draft: DraftPoState } | { ok: false; error: string }> {
    const existing = await this.getDraft(nowMs);
    const mergedItems = existing ? existing.items.map((i) => ({ ...i })) : [];

    for (const incoming of patch.items ?? []) {
      const idx = mergedItems.findIndex((i) => i.productId === incoming.productId);
      if (idx >= 0) {
        const nextQty = mergedItems[idx]!.quantity + incoming.quantity;
        if (nextQty > 10_000) {
          return { ok: false, error: `Quantity for "${incoming.productId}" would exceed 10,000 units.` };
        }
        mergedItems[idx] = { productId: incoming.productId, quantity: nextQty };
      } else {
        mergedItems.push({ productId: incoming.productId, quantity: incoming.quantity });
      }
    }

    if (mergedItems.length > 20) {
      return { ok: false, error: "Draft purchase orders can hold at most 20 unique line items." };
    }

    const nextDraft: DraftPoState = {
      orgId: patch.orgId,
      userId: patch.userId,
      supplierId: patch.supplierId ?? existing?.supplierId,
      notes: patch.notes ?? existing?.notes,
      items: mergedItems,
      createdAt: existing?.createdAt ?? nowMs,
      updatedAt: nowMs,
      expiresAt: nowMs + DRAFT_IDLE_TTL_MS,
    };

    if (!nextDraft.supplierId && !nextDraft.notes && nextDraft.items.length === 0) {
      return { ok: false, error: "Provide at least supplierId, notes, or items for the PO draft." };
    }

    await this.ctx.storage.put(DRAFT_STORAGE_KEY, nextDraft);
    await this.ctx.storage.setAlarm(nextDraft.expiresAt);
    return { ok: true, draft: nextDraft };
  }

  async clearDraft(): Promise<{ cleared: boolean; previousItemCount: number }> {
    const existing = await this.ctx.storage.get<DraftPoState>(DRAFT_STORAGE_KEY);
    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
    await this.ctx.storage.deleteAlarm();
    return {
      cleared: Boolean(existing),
      previousItemCount: existing?.items.length ?? 0,
    };
  }

  override async alarm(): Promise<void> {
    const expired = await this.ctx.storage.get<DraftPoState>(DRAFT_STORAGE_KEY);
    await this.ctx.storage.delete(DRAFT_STORAGE_KEY);
    if (expired) {
      emitStructuredAuditLog({
        actor: serviceActorForOrg(expired.orgId, "service:po-draft-gc"),
        tool: "po_draft_ttl_alarm",
        outcome: "service_run",
        reasonCode: "draft_expired",
        durationMs: 0,
      });
    }
  }
}
