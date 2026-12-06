import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import * as z from "zod";
import { emitStructuredAuditLog } from "./audit";
import type { SqlExecutor } from "./db";
import {
  resolveOrgTierFromDb,
  resolveSharedConnectionString,
  routeForTenant,
  type TenantRouterEnv,
} from "./router";
import { stripUserAuthHeaders } from "./security";
import {
  createTenantEnvelope,
  resolveTenantContext,
  tenantKey,
  type TenantContext,
} from "./tenant";
import {
  getUserStateStub,
  type StockroomEventName,
  type UserEventSubscription,
  type UserState,
} from "./user-state";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const EVENTS_FEED_URI = "ui://stockroom/events-feed.html";
export const DEFAULT_POLL_INTERVAL_MS = 5000;
export const DEFAULT_WEBHOOK_TTL_MS = 3600_000;
export const MIN_WEBHOOK_TTL_MS = 60_000;
export const MAX_WEBHOOK_TTL_MS = 86_400_000;

export const EventNameSchema = z.enum(["order.created", "sales.threshold_reached"]);

export const ListRecentEventsInputSchema = z.object({
  sinceCursor: z
    .string()
    .trim()
    .regex(/^\d+$/)
    .optional()
    .describe("Optional monotonic event sequence cursor returned by a previous poll; omit to fetch the latest events."),
  eventName: EventNameSchema.optional().describe("Optional filter for 'order.created' or 'sales.threshold_reached'."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of events to return (1 to 50)."),
});

export interface StockroomEventDescriptor {
  name: StockroomEventName;
  description: string;
  delivery: Array<"poll" | "webhook">;
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}

/**
 * Documented MCP Event definitions: small, actionable payloads with no full PII records.
 * Clients fetch complete order details via get_order or start reports via generate_sales_report.
 */
export const STOCKROOM_EVENT_DESCRIPTORS: StockroomEventDescriptor[] = [
  {
    name: "order.created",
    description:
      "Emitted transactionally when a non-cancelled company order is committed via create_order or submit_draft. Carries orderId, customerName, totalUsd, status, itemCount, and orderDate (never full customer contact records).",
    delivery: ["poll", "webhook"],
    inputSchema: {
      type: "object",
      properties: {
        minTotalUsd: {
          type: "number",
          minimum: 0,
          description: "Optional filter to deliver only orders at or above this USD total.",
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        orderId: { type: "string" },
        customerName: { type: "string" },
        orderDate: { type: "string", format: "date" },
        status: { type: "string", enum: ["pending", "paid"] },
        itemCount: { type: "integer" },
        totalUsd: { type: "number" },
      },
      required: ["orderId", "customerName", "orderDate", "status", "itemCount", "totalUsd"],
    },
  },
  {
    name: "sales.threshold_reached",
    description:
      "Emitted once per (month, thresholdUsd) inside the order transaction when monthly non-cancelled revenue crosses company_settings.sales_threshold_usd.",
    delivery: ["poll", "webhook"],
    inputSchema: {
      type: "object",
      properties: {
        month: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}$",
          description: "Optional YYYY-MM month filter.",
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        month: { type: "string" },
        monthlyTotalUsd: { type: "number" },
        thresholdUsd: { type: "number" },
        currency: { type: "string" },
        triggeringOrderId: { type: "string" },
      },
      required: ["month", "monthlyTotalUsd", "thresholdUsd", "currency", "triggeringOrderId"],
    },
  },
];

export const EventQueueMessageSchema = z.object({
  kind: z.literal("publish_outbox_events"),
  envelope: z.object({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    requestId: z.string().min(1),
    emitterRole: z.string().min(1),
  }),
  eventIds: z.array(z.string().min(1)).min(1).max(20),
});

export type EventQueueMessage = z.infer<typeof EventQueueMessageSchema>;

export interface EventOccurrence {
  eventId: string;
  name: StockroomEventName;
  timestamp: string;
  data: Record<string, unknown>;
  cursor: string;
}

const EventsListParamsSchema = z.object({
  cursor: z.string().optional(),
});

const EventsPollParamsSchema = z.object({
  name: EventNameSchema.optional(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().positive().optional(),
  maxEvents: z.number().int().min(1).max(100).optional(),
});

const EventsSubscribeParamsSchema = z.object({
  name: EventNameSchema,
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({
    url: z.string().url().max(500),
    secret: z.string().min(16).max(256).optional(),
    ttlMs: z.number().int().positive().nullable().optional(),
  }),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().positive().optional(),
});

const EventsUnsubscribeParamsSchema = z.object({
  name: EventNameSchema,
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({
    url: z.string().url().max(500),
  }),
});

export type WebhookFetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

function isPrivateOrDisallowedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrDisallowedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "::" || host === "::1") return true;
  if (host.startsWith("fc") || host.startsWith("fd")) return true; // fc00::/7 ULA
  if (/^fe[89ab][0-9a-f]:/.test(host) || host.startsWith("fe80")) return true; // fe80::/10 link-local
  if (host.startsWith("::ffff:")) {
    const v4 = host.slice("::ffff:".length);
    if (isPrivateOrDisallowedIpv4(v4)) return true;
  }
  return false;
}

/**
 * Validate a webhook callback URL strictly against SSRF rules before saving OR fetching:
 * - https only (no http, file, ws, etc.)
 * - no embedded userinfo or non-443 ports
 * - rejects localhost, *.local, *.internal, metadata endpoints, private/loopback/link-local IPs.
 */
export function validateWebhookUrl(
  rawUrl: string,
): { ok: true; normalizedUrl: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Invalid webhook URL." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Webhook callback URLs must use https://." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Webhook URLs must not contain embedded credentials." };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, error: "Webhook URLs must use standard port 443." };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    host === "metadata"
  ) {
    return { ok: false, error: `Disallowed internal/local webhook host "${host}".` };
  }

  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) && isPrivateOrDisallowedIpv4(host)) {
    return { ok: false, error: `Disallowed private/non-routable IPv4 webhook address "${host}".` };
  }
  if ((host.includes(":") || host.startsWith("[")) && isPrivateOrDisallowedIpv6(host)) {
    return { ok: false, error: `Disallowed private/loopback IPv6 webhook address "${host}".` };
  }

  return { ok: true, normalizedUrl: parsed.toString() };
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function signWebhookPayload(
  secret: string,
  webhookId: string,
  timestampSeconds: string,
  bodyString: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedContent = `${webhookId}.${timestampSeconds}.${bodyString}`;
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedContent),
  );
  const bytes = new Uint8Array(sig);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `v1,${btoa(binary)}`;
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function eventMatchesArguments(
  name: StockroomEventName,
  payload: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
): boolean {
  if (!args) return true;
  if (name === "order.created" && typeof args.minTotalUsd === "number") {
    return Number(payload.totalUsd ?? 0) >= args.minTotalUsd;
  }
  if (name === "sales.threshold_reached" && typeof args.month === "string") {
    return String(payload.month ?? "") === args.month;
  }
  return true;
}

/**
 * Reads events using the strictly monotonic Postgres BIGSERIAL `seq` column
 * so simultaneous events within the same millisecond are never missed or duplicated.
 */
export async function pollEventsFromOutbox(
  db: SqlExecutor,
  orgId: string,
  options: {
    name?: StockroomEventName;
    arguments?: Record<string, unknown>;
    cursor: string | null;
    maxAgeMs?: number;
    maxEvents?: number;
    includeHistoryWhenCursorNull?: boolean;
  },
): Promise<{
  events: EventOccurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}> {
  const maxEvents = Math.max(1, Math.min(100, options.maxEvents ?? 50));

  if (options.cursor === null && !options.includeHistoryWhenCursorNull) {
    const headRes = await db.query<{ max_seq: string }>(
      `
      SELECT COALESCE(MAX(seq), 0)::text AS max_seq
      FROM public.event_outbox
      WHERE org_id = $1
      `,
      [orgId],
    );
    const maxSeq = String(headRes.rows[0]?.max_seq ?? "0");
    return {
      events: [],
      cursor: maxSeq,
      truncated: false,
      hasMore: false,
      nextPollMs: DEFAULT_POLL_INTERVAL_MS,
    };
  }

  let afterSeq = 0;
  if (options.cursor !== null) {
    if (!/^\d+$/.test(options.cursor)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid event cursor.");
    }
    afterSeq = Number(options.cursor);
  }

  let truncated = false;
  let minCreatedAtIso: string | null = null;
  if (options.maxAgeMs && options.maxAgeMs > 0) {
    minCreatedAtIso = new Date(Date.now() - options.maxAgeMs).toISOString();
    const gapRes = await db.query<{ skipped_count: string }>(
      `
      SELECT COUNT(*)::text AS skipped_count
      FROM public.event_outbox
      WHERE org_id = $1
        AND seq > $2
        AND created_at < $3::timestamptz
      `,
      [orgId, afterSeq, minCreatedAtIso],
    );
    truncated = Number(gapRes.rows[0]?.skipped_count ?? 0) > 0;
  }

  const params: unknown[] = [orgId, afterSeq];
  const conditions = ["org_id = $1", "seq > $2"];
  if (options.name) {
    params.push(options.name);
    conditions.push(`event_name = $${params.length}`);
  }
  if (minCreatedAtIso) {
    params.push(minCreatedAtIso);
    conditions.push(`created_at >= $${params.length}::timestamptz`);
  }
  const fetchLimit = maxEvents + 1;
  params.push(fetchLimit);

  const res = await db.query<{
    seq: number | string;
    event_id: string;
    event_name: StockroomEventName;
    payload: Record<string, unknown> | string;
    created_at: string;
  }>(
    `
    SELECT
      seq,
      event_id,
      event_name,
      payload,
      created_at::text AS created_at
    FROM public.event_outbox
    WHERE ${conditions.join(" AND ")}
    ORDER BY seq ASC
    LIMIT $${params.length}
    `,
    params,
  );

  const rawRows = res.rows;
  const hasMore = rawRows.length > maxEvents;
  const slice = hasMore ? rawRows.slice(0, maxEvents) : rawRows;

  let nextCursor = String(afterSeq);
  const events: EventOccurrence[] = [];
  for (const row of slice) {
    const seqStr = String(row.seq);
    nextCursor = seqStr;
    const parsedData =
      typeof row.payload === "string"
        ? (JSON.parse(row.payload || "{}") as Record<string, unknown>)
        : row.payload ?? {};
    if (!eventMatchesArguments(row.event_name, parsedData, options.arguments)) {
      continue;
    }
    const ts = Date.parse(row.created_at);
    events.push({
      eventId: row.event_id,
      name: row.event_name,
      timestamp: Number.isNaN(ts) ? new Date().toISOString() : new Date(ts).toISOString(),
      data: parsedData,
      cursor: seqStr,
    });
  }

  return {
    events,
    cursor: nextCursor,
    truncated,
    hasMore,
    nextPollMs: DEFAULT_POLL_INTERVAL_MS,
  };
}

export async function listRecentEventsForTenant(
  db: SqlExecutor,
  orgId: string,
  params: {
    sinceCursor?: string;
    eventName?: StockroomEventName;
    limit?: number;
  },
): Promise<{
  events: EventOccurrence[];
  cursor: string;
  hasMore: boolean;
}> {
  if (params.sinceCursor !== undefined) {
    const polled = await pollEventsFromOutbox(db, orgId, {
      name: params.eventName,
      cursor: params.sinceCursor,
      maxEvents: params.limit ?? 20,
    });
    return {
      events: polled.events,
      cursor: polled.cursor,
      hasMore: polled.hasMore,
    };
  }

  const limit = Math.max(1, Math.min(50, params.limit ?? 20));
  const sqlParams: unknown[] = [orgId];
  const whereParts = ["org_id = $1"];
  if (params.eventName) {
    sqlParams.push(params.eventName);
    whereParts.push(`event_name = $${sqlParams.length}`);
  }
  sqlParams.push(limit + 1);

  const res = await db.query<{
    seq: number | string;
    event_id: string;
    event_name: StockroomEventName;
    payload: Record<string, unknown> | string;
    created_at: string;
  }>(
    `
    SELECT
      seq,
      event_id,
      event_name,
      payload,
      created_at::text AS created_at
    FROM public.event_outbox
    WHERE ${whereParts.join(" AND ")}
    ORDER BY seq DESC
    LIMIT $${sqlParams.length}
    `,
    sqlParams,
  );

  const hasMore = res.rows.length > limit;
  const rows = (hasMore ? res.rows.slice(0, limit) : res.rows).reverse();
  let cursor = "0";
  const events: EventOccurrence[] = rows.map((row) => {
    const seqStr = String(row.seq);
    cursor = seqStr;
    const parsedData =
      typeof row.payload === "string"
        ? (JSON.parse(row.payload || "{}") as Record<string, unknown>)
        : row.payload ?? {};
    const ts = Date.parse(row.created_at);
    return {
      eventId: row.event_id,
      name: row.event_name,
      timestamp: Number.isNaN(ts) ? new Date().toISOString() : new Date(ts).toISOString(),
      data: parsedData,
      cursor: seqStr,
    };
  });

  return { events, cursor, hasMore };
}

export async function enqueueOutboxEvents(params: {
  queue?: Queue<EventQueueMessage>;
  tenant: TenantContext;
  userState: DurableObjectNamespace<UserState>;
  emittedEvents: Array<{
    eventId: string;
    eventName: StockroomEventName;
    payload: Record<string, unknown>;
  }>;
}): Promise<{ enqueued: boolean }> {
  if (params.emittedEvents.length === 0) {
    return { enqueued: false };
  }

  for (const evt of params.emittedEvents) {
    if (evt.eventName === "sales.threshold_reached") {
      try {
        const stub = getUserStateStub(params.userState, params.tenant);
        await stub.recordThresholdReached({
          orgId: params.tenant.orgId,
          month: String(evt.payload.month ?? ""),
          thresholdUsd: Number(evt.payload.thresholdUsd ?? 0),
          monthlyTotalUsd: Number(evt.payload.monthlyTotalUsd ?? 0),
          eventId: evt.eventId,
          notifiedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal: outbox row in Neon remains the durable source of truth.
      }
    }
  }

  if (!params.queue) {
    return { enqueued: false };
  }

  try {
    await params.queue.send({
      kind: "publish_outbox_events",
      envelope: {
        ...createTenantEnvelope(params.tenant),
        emitterRole: params.tenant.role,
      },
      eventIds: params.emittedEvents.map((e) => e.eventId),
    });
    return { enqueued: true };
  } catch {
    // Non-fatal: events remain safely persisted in public.event_outbox for poll/retry.
    return { enqueued: false };
  }
}

export async function deliverWebhookHttp(params: {
  url: string;
  secret: string;
  subscriptionId?: string;
  webhookId: string;
  body: Record<string, unknown>;
  fetcher?: WebhookFetcher;
}): Promise<{ ok: true; status: number; text: string } | { ok: false; reason: string }> {
  const safeCheck = validateWebhookUrl(params.url);
  if (!safeCheck.ok) {
    return { ok: false, reason: "ssrf_blocked" };
  }

  const timestamp = String(Math.floor(Date.now() / 1000));
  const bodyStr = JSON.stringify(params.body);
  const signature = await signWebhookPayload(
    params.secret,
    params.webhookId,
    timestamp,
    bodyStr,
  );

  const headers = stripUserAuthHeaders({
    "Content-Type": "application/json",
    "webhook-id": params.webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
    ...(params.subscriptionId
      ? { "X-MCP-Subscription-Id": params.subscriptionId }
      : {}),
  });

  const fetcher = params.fetcher ?? fetch;
  try {
    const res = await fetcher(safeCheck.normalizedUrl, {
      method: "POST",
      redirect: "manual",
      headers,
      body: bodyStr,
    });

    if (res.status >= 300 && res.status < 400) {
      return { ok: false, reason: "redirect_blocked" };
    }
    const text = await res.text();
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, status: res.status, text };
    }
    return { ok: false, reason: res.status >= 500 ? "http_5xx" : "http_4xx" };
  } catch {
    return { ok: false, reason: "connection_refused" };
  }
}

export async function handleEventsQueueBatch(
  batch: MessageBatch<unknown>,
  deps: {
    db: D1Database;
    kv: KVNamespace;
    userState: DurableObjectNamespace<UserState>;
    routerEnv: TenantRouterEnv;
    fetcher?: WebhookFetcher;
  },
): Promise<void> {
  const sharedConn = resolveSharedConnectionString(deps.routerEnv);

  for (const msg of batch.messages) {
    const parsed = EventQueueMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      msg.ack();
      continue;
    }

    const { envelope, eventIds } = parsed.data;

    // Step 15 security rule: re-check live D1 membership AND emitter role before delivering queued events.
    const emitterTenant = await resolveTenantContext({
      d1: deps.db,
      sharedConnectionString: sharedConn,
      userId: envelope.userId,
      tokenOrgId: envelope.orgId,
    });

    const isDemoted =
      emitterTenant !== null &&
      envelope.emitterRole !== "member" &&
      emitterTenant.role === "member";

    if (!emitterTenant || isDemoted) {
      const reason = !emitterTenant
        ? "Authorization revoked: event emitter is no longer a member of this company."
        : `Authorization downgraded: emitter role changed from "${envelope.emitterRole}" to "${emitterTenant.role}".`;
      emitStructuredAuditLog({
        actor: {
          orgId: envelope.orgId,
          actorId: envelope.userId,
          actorType: "user",
          role: emitterTenant?.role ?? "revoked",
          requestId: envelope.requestId,
        },
        tool: "events_queue_consumer",
        outcome: "denied",
        reasonCode: !emitterTenant ? "member_removed_mid_run" : "role_demoted_mid_run",
        durationMs: 0,
      });
      try {
        const tier = await resolveOrgTierFromDb(deps.routerEnv, envelope.orgId);
        await routeForTenant(deps.routerEnv, { orgId: envelope.orgId, tier }, async (db) => {
          await db.query(
            `
            UPDATE public.event_outbox
            SET
              delivery_attempts = delivery_attempts + 1,
              last_error = $3
            WHERE org_id = $1 AND event_id = ANY($2::text[])
            `,
            [envelope.orgId, eventIds, reason],
          );
        });
      } catch {
        // Ignore error logging failure.
      }
      msg.ack();
      continue;
    }

    const events = await routeForTenant(deps.routerEnv, emitterTenant, async (db) => {
      const res = await db.query<{
        seq: number | string;
        event_id: string;
        event_name: StockroomEventName;
        payload: Record<string, unknown> | string;
        created_at: string;
      }>(
        `
        SELECT seq, event_id, event_name, payload, created_at::text AS created_at
        FROM public.event_outbox
        WHERE org_id = $1 AND event_id = ANY($2::text[])
        ORDER BY seq ASC
        `,
        [emitterTenant.orgId, eventIds],
      );
      return res.rows;
    });

    if (events.length === 0) {
      msg.ack();
      continue;
    }

    // Fan out only to verified subscribers inside the SAME company.
    const indexKey = tenantKey(emitterTenant, "event_subscribers");
    const rawSubs = (await deps.kv.get<string[]>(indexKey, "json")) ?? [];
    const activeSubscriberIds: string[] = [];

    for (const subUserId of rawSubs) {
      const subTenant = await resolveTenantContext({
        d1: deps.db,
        sharedConnectionString: sharedConn,
        userId: subUserId,
        tokenOrgId: emitterTenant.orgId,
      });

      const subStub = deps.userState.get(
        deps.userState.idFromName(
          `org:${emitterTenant.orgId}:user:${subUserId}`,
        ),
      );
      const userSubs = await subStub.listEventSubscriptions();

      if (!subTenant) {
        // Subscriber removed from D1 -> terminate subscriptions cleanly without sending business events.
        for (const sub of userSubs) {
          await deliverWebhookHttp({
            url: sub.deliveryUrl,
            secret: sub.secret,
            subscriptionId: sub.id,
            webhookId: `msg_terminated_${sub.id}`,
            body: {
              type: "terminated",
              error: { code: 403, message: "Authorization revoked." },
            },
            fetcher: deps.fetcher,
          });
          await subStub.removeEventSubscriptionById(sub.id);
        }
        continue;
      }

      if (userSubs.length > 0) {
        activeSubscriberIds.push(subUserId);
      }

      for (const sub of userSubs) {
        const subArgs = JSON.parse(sub.canonicalArgs || "{}") as Record<string, unknown>;
        for (const row of events) {
          if (row.event_name !== sub.eventName) continue;
          const payloadObj =
            typeof row.payload === "string"
              ? (JSON.parse(row.payload || "{}") as Record<string, unknown>)
              : row.payload ?? {};
          if (!eventMatchesArguments(row.event_name, payloadObj, subArgs)) {
            continue;
          }
          const ts = Date.parse(row.created_at);
          const occurrence: EventOccurrence = {
            eventId: row.event_id,
            name: row.event_name,
            timestamp: Number.isNaN(ts) ? new Date().toISOString() : new Date(ts).toISOString(),
            data: payloadObj,
            cursor: String(row.seq),
          };
          const outcome = await deliverWebhookHttp({
            url: sub.deliveryUrl,
            secret: sub.secret,
            subscriptionId: sub.id,
            webhookId: row.event_id,
            body: occurrence as unknown as Record<string, unknown>,
            fetcher: deps.fetcher,
          });
          await subStub.recordWebhookDeliveryResult(sub.id, {
            lastCursor: occurrence.cursor,
            lastDeliveryAt: new Date().toISOString(),
            active: outcome.ok,
            lastError: outcome.ok ? null : outcome.reason,
          });
        }
      }
    }

    if (activeSubscriberIds.length !== rawSubs.length) {
      await deps.kv.put(indexKey, JSON.stringify(activeSubscriberIds));
    }

    await routeForTenant(deps.routerEnv, emitterTenant, async (db) => {
      await db.query(
        `
        UPDATE public.event_outbox
        SET
          published_at = COALESCE(published_at, NOW()),
          delivery_attempts = delivery_attempts + 1
        WHERE org_id = $1 AND event_id = ANY($2::text[])
        `,
        [emitterTenant.orgId, eventIds],
      );
    });

    msg.ack();
  }
}

export function registerMcpEventHandlers(
  server: McpServer,
  deps: {
    requireTenant: (ctx: unknown) => TenantContext;
    getRouterEnv: () => TenantRouterEnv;
    getUserState: () => DurableObjectNamespace<UserState>;
    getKv: () => KVNamespace;
    getFetcher?: () => WebhookFetcher;
  },
): void {
  type CustomSetRequestHandler = (
    method: string,
    schemas: { params: z.ZodType },
    handler: (
      params: Record<string, unknown>,
      ctx: unknown,
    ) => Promise<Record<string, unknown>>,
  ) => void;

  const setHandler = server.server.setRequestHandler.bind(
    server.server,
  ) as unknown as CustomSetRequestHandler;

  setHandler(
    "events/list",
    { params: EventsListParamsSchema },
    async () => {
      return {
        events: STOCKROOM_EVENT_DESCRIPTORS,
      };
    },
  );

  setHandler(
    "events/poll",
    { params: EventsPollParamsSchema },
    async (params, ctx) => {
      const tenant = deps.requireTenant(ctx);
      const parsed = EventsPollParamsSchema.parse(params);
      return routeForTenant(deps.getRouterEnv(), tenant, (db) =>
        pollEventsFromOutbox(db, tenant.orgId, {
          name: parsed.name,
          arguments: parsed.arguments,
          cursor: parsed.cursor ?? null,
          maxAgeMs: parsed.maxAgeMs,
          maxEvents: parsed.maxEvents,
        }),
      );
    },
  );

  setHandler(
    "events/subscribe",
    { params: EventsSubscribeParamsSchema },
    async (params, ctx) => {
      const tenant = deps.requireTenant(ctx);
      const parsed = EventsSubscribeParamsSchema.parse(params);
      const urlCheck = validateWebhookUrl(parsed.delivery.url);
      if (!urlCheck.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, urlCheck.error);
      }

      const args = parsed.arguments ?? {};
      const canonicalArgs = canonicalizeJson(args);
      const subIdHash = await sha256Hex(
        `${tenant.userId}|${tenant.orgId}|${urlCheck.normalizedUrl}|${parsed.name}|${canonicalArgs}`,
      );
      const subId = `sub_${subIdHash.slice(0, 16)}`;
      const secret = parsed.delivery.secret ?? `whsec_${subIdHash.slice(16, 48)}`;

      // Verify webhook intent before activating delivery (SEP-3415 endpoint verification challenge).
      const challengeNonce = crypto.randomUUID();
      const verificationOutcome = await deliverWebhookHttp({
        url: urlCheck.normalizedUrl,
        secret,
        subscriptionId: subId,
        webhookId: `msg_verification_${challengeNonce.slice(0, 12)}`,
        body: { type: "verification", challenge: challengeNonce },
        fetcher: deps.getFetcher?.(),
      });

      if (!verificationOutcome.ok) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Webhook endpoint verification failed (${verificationOutcome.reason}).`,
        );
      }

      let echoed = "";
      try {
        const json = JSON.parse(verificationOutcome.text) as { challenge?: unknown };
        echoed = typeof json.challenge === "string" ? json.challenge : "";
      } catch {
        echoed = verificationOutcome.text.trim();
      }
      if (!constantTimeEquals(echoed, challengeNonce)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Webhook endpoint verification failed (challenge_failed).",
        );
      }

      const requestedTtl = parsed.delivery.ttlMs;
      const grantedTtlMs =
        requestedTtl === null
          ? null
          : Math.max(
              MIN_WEBHOOK_TTL_MS,
              Math.min(MAX_WEBHOOK_TTL_MS, requestedTtl ?? DEFAULT_WEBHOOK_TTL_MS),
            );
      const nowIso = new Date().toISOString();
      const refreshBefore =
        grantedTtlMs === null
          ? null
          : new Date(Date.now() + grantedTtlMs).toISOString();

      const pollHead = await routeForTenant(deps.getRouterEnv(), tenant, (db) =>
        pollEventsFromOutbox(db, tenant.orgId, {
          name: parsed.name,
          arguments: args,
          cursor: parsed.cursor ?? null,
          maxAgeMs: parsed.maxAgeMs,
        }),
      );

      const sub: UserEventSubscription = {
        id: subId,
        orgId: tenant.orgId,
        userId: tenant.userId,
        eventName: parsed.name,
        canonicalArgs,
        deliveryUrl: urlCheck.normalizedUrl,
        secret,
        createdAt: nowIso,
        refreshBefore,
        ttlMs: grantedTtlMs,
        lastCursor: pollHead.cursor,
        active: true,
        lastDeliveryAt: null,
        lastError: null,
      };

      const stub = getUserStateStub(deps.getUserState(), tenant);
      await stub.upsertEventSubscription(sub);

      const indexKey = tenantKey(tenant, "event_subscribers");
      const currentUsers = (await deps.getKv().get<string[]>(indexKey, "json")) ?? [];
      if (!currentUsers.includes(tenant.userId)) {
        await deps.getKv().put(
          indexKey,
          JSON.stringify([...currentUsers, tenant.userId]),
        );
      }

      return {
        id: subId,
        refreshBefore,
        cursor: pollHead.cursor,
        truncated: pollHead.truncated,
        deliveryStatus: {
          active: true,
          lastDeliveryAt: null,
          lastError: null,
        },
      };
    },
  );

  setHandler(
    "events/unsubscribe",
    { params: EventsUnsubscribeParamsSchema },
    async (params, ctx) => {
      const tenant = deps.requireTenant(ctx);
      const parsed = EventsUnsubscribeParamsSchema.parse(params);
      const urlCheck = validateWebhookUrl(parsed.delivery.url);
      if (!urlCheck.ok) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, urlCheck.error);
      }

      const canonicalArgs = canonicalizeJson(parsed.arguments ?? {});
      const stub = getUserStateStub(deps.getUserState(), tenant);
      await stub.removeEventSubscription({
        deliveryUrl: urlCheck.normalizedUrl,
        eventName: parsed.name,
        canonicalArgs,
      });

      const remaining = await stub.listEventSubscriptions();
      if (remaining.length === 0) {
        const indexKey = tenantKey(tenant, "event_subscribers");
        const currentUsers = (await deps.getKv().get<string[]>(indexKey, "json")) ?? [];
        const filtered = currentUsers.filter((u) => u !== tenant.userId);
        await deps.getKv().put(indexKey, JSON.stringify(filtered));
      }

      return {};
    },
  );
}
