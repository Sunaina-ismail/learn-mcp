import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant";

export const CONFIRMATION_TTL_SECONDS = 300;
export const MIN_CONFIRMATION_SECRET_BYTES = 32;

export interface PendingConfirmationPayload {
  v: 1;
  orgId: string;
  userId: string;
  tool: string;
  argsDigest: string;
  phrase: string;
  actionSummary: string;
  issuedAt: number;
}

const textEncoder = new TextEncoder();

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const val = (value as Record<string, unknown>)[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val);
    }
  }
  return sorted;
}

/**
 * Computes a stable SHA-256 hex digest of canonical JSON arguments so a sealed
 * confirmation for one record/argument set can never be replayed on another.
 */
export async function computeArgsDigest(payload: unknown): Promise<string> {
  const canonicalJson = JSON.stringify(canonicalizeValue(payload));
  const hashBuf = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(canonicalJson),
  );
  return Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Extracts the cryptographically bound identity tuple fed into MCP SDK v2's
 * `createRequestStateCodec({ bind })`.
 *
 * `createRequestStateCodec` itself only stores an opaque truncated HMAC of what
 * `bind(ctx)` returns — so putting `orgId`, `userId`, and `method` here makes
 * any wire `requestState` fail verification before the tool runs if replayed
 * from another company, another user in the same company, or another RPC method.
 */
export function confirmationBindKey(ctx: ServerContext): string {
  const extra = ctx.http?.authInfo?.extra as Partial<TenantContext> | undefined;
  const orgId = typeof extra?.orgId === "string" ? extra.orgId.trim() : "";
  const userId = typeof extra?.userId === "string" ? extra.userId.trim() : "";
  if (!orgId || !userId) {
    throw new Error("Missing authenticated tenant/user binding for requestState.");
  }
  return `${orgId}\0${userId}\0${ctx.mcpReq.method}`;
}

export function createConfirmationCodec(secret: string, ttlSeconds = CONFIRMATION_TTL_SECONDS) {
  const trimmed = secret.trim();
  const byteLen = textEncoder.encode(trimmed).byteLength;
  if (byteLen < MIN_CONFIRMATION_SECRET_BYTES) {
    throw new RangeError(
      `CONFIRMATION_SECRET must be at least ${MIN_CONFIRMATION_SECRET_BYTES} bytes (got ${byteLen}).`,
    );
  }

  return createRequestStateCodec<PendingConfirmationPayload>({
    key: trimmed,
    ttlSeconds,
    bind: confirmationBindKey,
  });
}

export type ConfirmationCodec = ReturnType<typeof createConfirmationCodec>;

/**
 * Detects whether the caller supports interactive elicitation / `input_required`:
 * - 2026-07-28 requests carrying `CLIENT_CAPABILITIES_META_KEY` with `inputRequests` or `elicitation`
 * - 2025-era sessions whose negotiated `ClientCapabilities` include `elicitation`
 */
export function clientSupportsElicitation(
  server: McpServer,
  ctx: ServerContext,
): boolean {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const envCaps = (envelope?.[CLIENT_CAPABILITIES_META_KEY] ??
    envelope?.clientCapabilities) as
    | { elicitation?: unknown }
    | undefined;
  if (envCaps?.elicitation !== undefined) {
    return true;
  }

  const negotiated = server.server.getClientCapabilities() as
    | { elicitation?: unknown }
    | undefined;
  return Boolean(negotiated?.elicitation);
}

export type ConfirmationGateResult =
  | { confirmed: true; mode: "elicitation" | "two_call" }
  | { confirmed: false; response: CallToolResult | InputRequiredResult; outcome: "confirmation_required" | "denied"; reasonCode: string };

/**
 * Enforces explicit human confirmation for destructive or irreversible tools.
 *
 * Supports two stateless paths backed by the exact same HMAC codec:
 * 1. MCP Elicitation / multi-round-trip `input_required` with form-mode `confirmText`
 * 2. Plain two-call fallback (`confirmationToken` + `confirmText`) for clients without elicitation
 */
export async function enforceDestructiveConfirmation(params: {
  server: McpServer;
  ctx: ServerContext;
  codec: ConfirmationCodec;
  tenant: TenantContext;
  tool: string;
  canonicalArgs: Record<string, unknown>;
  expectedPhrase: string;
  actionSummary: string;
  fieldLabel: string;
  providedToken?: string;
  providedConfirmText?: string;
}): Promise<ConfirmationGateResult> {
  const argsDigest = await computeArgsDigest({
    orgId: params.tenant.orgId,
    userId: params.tenant.userId,
    tool: params.tool,
    args: params.canonicalArgs,
  });

  // 1. Check multi-round-trip `input_required` retry state (already signature/expiry/bind verified by ServerOptions.requestState.verify).
  const verifiedState = params.ctx.mcpReq.requestState<PendingConfirmationPayload>();
  const confirmResponse = params.ctx.mcpReq.inputResponses?.confirm as
    | { action?: string; content?: Record<string, unknown> }
    | undefined;

  if (verifiedState !== undefined || confirmResponse !== undefined) {
    if (!verifiedState) {
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: "missing_request_state",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: "403 Confirmation refused: Missing sealed requestState for confirmation retry. Start a fresh tool call.",
            },
          ],
        },
      };
    }

    if (
      verifiedState.v !== 1 ||
      verifiedState.orgId !== params.tenant.orgId ||
      verifiedState.userId !== params.tenant.userId ||
      verifiedState.tool !== params.tool ||
      verifiedState.argsDigest !== argsDigest
    ) {
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: "confirmation_context_mismatch",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: "403 Confirmation refused: Confirmation state does not match this company, user, tool, or arguments.",
            },
          ],
        },
      };
    }

    if (confirmResponse?.action !== "accept") {
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: "confirmation_declined",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Action cancelled: confirmation for "${params.tool}" was declined or cancelled by the user.`,
            },
          ],
        },
      };
    }

    const typed =
      typeof confirmResponse.content?.confirmText === "string"
        ? confirmResponse.content.confirmText.trim()
        : "";
    if (typed !== params.expectedPhrase) {
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: "confirmation_phrase_mismatch",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Confirmation refused: Expected "${params.expectedPhrase}" to confirm "${params.tool}". Received a different confirmation phrase.`,
            },
          ],
        },
      };
    }

    return { confirmed: true, mode: "elicitation" };
  }

  // 2. Check two-call fallback parameters (`confirmationToken` / `confirmText`).
  if (params.providedToken !== undefined || params.providedConfirmText !== undefined) {
    if (!params.providedToken) {
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: "missing_confirmation_token",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Confirmation refused: Missing sealed confirmationToken. Call "${params.tool}" without confirmationToken first to obtain one.`,
            },
          ],
        },
      };
    }

    let decoded: PendingConfirmationPayload;
    try {
      decoded = await params.codec.verify(params.providedToken, params.ctx);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "invalid";
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: `confirmation_${reason}`,
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: `403 Confirmation refused: Sealed confirmation token rejected (${reason}). Request a fresh confirmation.`,
            },
          ],
        },
      };
    }

    if (
      decoded.v !== 1 ||
      decoded.orgId !== params.tenant.orgId ||
      decoded.userId !== params.tenant.userId ||
      decoded.tool !== params.tool ||
      decoded.argsDigest !== argsDigest
    ) {
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: "confirmation_context_mismatch",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: "403 Confirmation refused: Confirmation token was minted for a different company, user, tool, or arguments.",
            },
          ],
        },
      };
    }

    const typed = (params.providedConfirmText ?? "").trim();
    if (typed !== params.expectedPhrase) {
      return {
        confirmed: false,
        outcome: "denied",
        reasonCode: "confirmation_phrase_mismatch",
        response: {
          isError: true,
          content: [
            {
              type: "text",
              text: `Confirmation refused: Type exact confirmation value "${params.expectedPhrase}" in confirmText to execute "${params.tool}".`,
            },
          ],
        },
      };
    }

    return { confirmed: true, mode: "two_call" };
  }

  // 3. First call: mint sealed requestState and either emit form-mode elicitation or two-call challenge.
  const payload: PendingConfirmationPayload = {
    v: 1,
    orgId: params.tenant.orgId,
    userId: params.tenant.userId,
    tool: params.tool,
    argsDigest,
    phrase: params.expectedPhrase,
    actionSummary: params.actionSummary,
    issuedAt: Date.now(),
  };

  const sealedToken = await params.codec.mint(payload, params.ctx);

  if (clientSupportsElicitation(params.server, params.ctx)) {
    return {
      confirmed: false,
      outcome: "confirmation_required",
      reasonCode: "elicitation_required",
      response: inputRequired({
        requestState: sealedToken,
        inputRequests: {
          confirm: inputRequired.elicit({
            mode: "form",
            message: `CONFIRM DESTRUCTIVE ACTION (${params.tool}): ${params.actionSummary} To proceed, type exact text "${params.expectedPhrase}" below.`,
            requestedSchema: {
              type: "object",
              properties: {
                confirmText: {
                  type: "string",
                  title: params.fieldLabel,
                  description: `Type "${params.expectedPhrase}" exactly to confirm.`,
                  minLength: 1,
                  maxLength: 200,
                },
              },
              required: ["confirmText"],
            },
          }),
        },
      }),
    };
  }

  const structuredContent = {
    requiresConfirmation: true,
    tool: params.tool,
    action: params.actionSummary,
    expectedConfirmText: params.expectedPhrase,
    confirmationToken: sealedToken,
    expiresInSeconds: CONFIRMATION_TTL_SECONDS,
    instructions: `Ask the user to explicitly confirm, then re-call "${params.tool}" with the same arguments plus confirmText="${params.expectedPhrase}" and confirmationToken.`,
  };

  return {
    confirmed: false,
    outcome: "confirmation_required",
    reasonCode: "two_call_confirmation_required",
    response: {
      isError: false,
      content: [
        {
          type: "text",
          text: `CONFIRMATION REQUIRED before executing "${params.tool}": ${params.actionSummary}\nDo NOT fabricate approval. Ask the user to confirm, then retry "${params.tool}" with identical arguments plus confirmText="${params.expectedPhrase}" and confirmationToken="${sealedToken}" (expires in ${CONFIRMATION_TTL_SECONDS}s).`,
        },
      ],
      structuredContent,
    },
  };
}
