import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { fetchCimdWithGuard } from "../../src/auth";
import {
  clientSupportsElicitation,
  computeArgsDigest,
  confirmationBindKey,
  CONFIRMATION_TTL_SECONDS,
  createConfirmationCodec,
  enforceDestructiveConfirmation,
  MIN_CONFIRMATION_SECRET_BYTES,
} from "../../src/confirmation";
import { renderConsentPage, renderLoginPage } from "../../src/pages";
import { redactSecrets, validateVerifiedJwtClaims } from "../../src/security";
import type { TenantContext } from "../../src/tenant";

const SECRET_32 = "a".repeat(MIN_CONFIRMATION_SECRET_BYTES);
const OTHER_SECRET_32 = "b".repeat(MIN_CONFIRMATION_SECRET_BYTES);

const TENANT_A: TenantContext = {
  orgId: "org_alpha",
  orgName: "Alpha Store",
  userId: "user_mgr_1",
  role: "owner",
  email: "owner@alpha.test",
  tier: "shared",
  requestId: "req_test_1",
};

const TENANT_B: TenantContext = {
  ...TENANT_A,
  orgId: "org_beta",
  orgName: "Beta Store",
};

function makeCtx(params: {
  orgId?: string;
  userId?: string;
  method?: string;
  requestState?: unknown;
  inputResponses?: Record<string, unknown>;
  envelope?: Record<string, unknown>;
}): ServerContext {
  return {
    mcpReq: {
      method: params.method ?? "tools/call",
      envelope: params.envelope,
      requestState: () => params.requestState,
      inputResponses: params.inputResponses,
    },
    http: {
      authInfo: {
        extra: {
          orgId: params.orgId,
          userId: params.userId,
        },
      },
    },
  } as unknown as ServerContext;
}

function makeFakeServer(withElicitation = false): McpServer {
  const srv = new McpServer({ name: "test", version: "1.0.0" });
  srv.server.getClientCapabilities = () =>
    withElicitation ? { elicitation: {} } : {};
  return srv;
}

describe("Sealed Confirmations, CIMD Guard, JWT & Auth Pages", () => {
  it("rejects CONFIRMATION_SECRET shorter than 32 bytes and accepts >= 32 bytes", () => {
    expect(() => createConfirmationCodec("too-short")).toThrow(RangeError);
    expect(() => createConfirmationCodec(" ".repeat(40))).toThrow(RangeError);
    expect(() => createConfirmationCodec(SECRET_32)).not.toThrow();
    expect(CONFIRMATION_TTL_SECONDS).toBe(300);
  });

  it("computes deterministic canonical SHA-256 digests regardless of key order", async () => {
    const d1 = await computeArgsDigest({ b: 2, a: 1, nested: { y: true, x: "hi" } });
    const d2 = await computeArgsDigest({ nested: { x: "hi", y: true }, a: 1, b: 2, ignored: undefined });
    const d3 = await computeArgsDigest({ a: 1, b: 3, nested: { x: "hi", y: true } });

    expect(d1).toMatch(/^[0-9a-f]{64}$/);
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
  });

  it("binds confirmationBindKey strictly to orgId, userId, and MCP method", () => {
    const ctx = makeCtx({ orgId: "org_1", userId: "usr_1", method: "tools/call" });
    expect(confirmationBindKey(ctx)).toBe("org_1\0usr_1\0tools/call");

    expect(() => confirmationBindKey(makeCtx({ orgId: "", userId: "usr_1" }))).toThrow(
      /Missing authenticated tenant\/user binding/,
    );
    expect(() => confirmationBindKey(makeCtx({ orgId: "org_1", userId: "   " }))).toThrow(
      /Missing authenticated tenant\/user binding/,
    );
  });

  it("issues and verifies sealed requestState and rejects cross-org, cross-user, wrong-secret, or tampered tokens", async () => {
    const codec = createConfirmationCodec(SECRET_32);
    const otherCodec = createConfirmationCodec(OTHER_SECRET_32);
    const ctxAlpha = makeCtx({ orgId: "org_alpha", userId: "user_1", method: "tools/call" });
    const ctxBeta = makeCtx({ orgId: "org_beta", userId: "user_1", method: "tools/call" });
    const ctxOtherUser = makeCtx({ orgId: "org_alpha", userId: "user_2", method: "tools/call" });

    const payload = {
      v: 1 as const,
      orgId: "org_alpha",
      userId: "user_1",
      tool: "approve_purchase_order",
      argsDigest: "abc123",
      phrase: "APPROVE po_1",
      actionSummary: "Approve PO po_1",
      issuedAt: Date.now(),
    };

    const sealed = await codec.mint(payload, ctxAlpha);
    expect(typeof sealed).toBe("string");

    const opened = await codec.verify(sealed, ctxAlpha);
    expect(opened).toEqual(payload);

    await expect(codec.verify(sealed, ctxBeta)).rejects.toThrow();
    await expect(codec.verify(sealed, ctxOtherUser)).rejects.toThrow();
    await expect(otherCodec.verify(sealed, ctxAlpha)).rejects.toThrow();
    await expect(codec.verify(`${sealed}tamper`, ctxAlpha)).rejects.toThrow();
  });

  it("detects elicitation capability from negotiated capabilities or request envelope", () => {
    const noCap = makeFakeServer(false);
    expect(clientSupportsElicitation(noCap, makeCtx({}))).toBe(false);
    expect(
      clientSupportsElicitation(
        noCap,
        makeCtx({ envelope: { clientCapabilities: { elicitation: {} } } }),
      ),
    ).toBe(true);

    const withCap = makeFakeServer(true);
    expect(clientSupportsElicitation(withCap, makeCtx({}))).toBe(true);
  });

  it("returns two-call confirmation challenge and enforces phrase + digest on fallback retry", async () => {
    const codec = createConfirmationCodec(SECRET_32);
    const server = makeFakeServer(false);
    const ctx = makeCtx({ orgId: TENANT_A.orgId, userId: TENANT_A.userId });

    const step1 = await enforceDestructiveConfirmation({
      server,
      ctx,
      codec,
      tenant: TENANT_A,
      tool: "reject_purchase_order",
      canonicalArgs: { poId: "po_101" },
      expectedPhrase: "REJECT po_101",
      actionSummary: "Reject PO po_101",
      fieldLabel: "Type REJECT po_101 to confirm",
    });

    expect(step1.confirmed).toBe(false);
    if (step1.confirmed) return;
    expect(step1.outcome).toBe("confirmation_required");

    const structured = (step1.response as { structuredContent?: { confirmationToken?: string } }).structuredContent;
    const token = structured?.confirmationToken ?? "";
    expect(token.length).toBeGreaterThan(20);

    // Wrong confirmation phrase fails
    const badPhrase = await enforceDestructiveConfirmation({
      server,
      ctx,
      codec,
      tenant: TENANT_A,
      tool: "reject_purchase_order",
      canonicalArgs: { poId: "po_101" },
      expectedPhrase: "REJECT po_101",
      actionSummary: "Reject PO po_101",
      fieldLabel: "Confirm",
      providedToken: token,
      providedConfirmText: "wrong phrase",
    });
    expect(badPhrase).toMatchObject({ confirmed: false, reasonCode: "confirmation_phrase_mismatch" });

    // Cross-company replay of same token fails
    const crossOrg = await enforceDestructiveConfirmation({
      server,
      ctx: makeCtx({ orgId: TENANT_B.orgId, userId: TENANT_B.userId }),
      codec,
      tenant: TENANT_B,
      tool: "reject_purchase_order",
      canonicalArgs: { poId: "po_101" },
      expectedPhrase: "REJECT po_101",
      actionSummary: "Reject PO po_101",
      fieldLabel: "Confirm",
      providedToken: token,
      providedConfirmText: "REJECT po_101",
    });
    expect(crossOrg).toMatchObject({ confirmed: false, outcome: "denied" });

    // Replaying token for a different poId (argsDigest mismatch) fails
    const differentArgs = await enforceDestructiveConfirmation({
      server,
      ctx,
      codec,
      tenant: TENANT_A,
      tool: "reject_purchase_order",
      canonicalArgs: { poId: "po_999" },
      expectedPhrase: "REJECT po_999",
      actionSummary: "Reject PO po_999",
      fieldLabel: "Confirm",
      providedToken: token,
      providedConfirmText: "REJECT po_999",
    });
    expect(differentArgs).toMatchObject({ confirmed: false, reasonCode: "confirmation_context_mismatch" });

    // Missing token on retry is rejected cleanly
    const missingTok = await enforceDestructiveConfirmation({
      server,
      ctx,
      codec,
      tenant: TENANT_A,
      tool: "reject_purchase_order",
      canonicalArgs: { poId: "po_101" },
      expectedPhrase: "REJECT po_101",
      actionSummary: "Reject PO po_101",
      fieldLabel: "Confirm",
      providedConfirmText: "REJECT po_101",
    });
    expect(missingTok).toMatchObject({ confirmed: false, reasonCode: "missing_confirmation_token" });

    // Matching company, user, args, and phrase succeeds
    const ok = await enforceDestructiveConfirmation({
      server,
      ctx,
      codec,
      tenant: TENANT_A,
      tool: "reject_purchase_order",
      canonicalArgs: { poId: "po_101" },
      expectedPhrase: "REJECT po_101",
      actionSummary: "Reject PO po_101",
      fieldLabel: "Confirm",
      providedToken: token,
      providedConfirmText: "REJECT po_101",
    });
    expect(ok).toEqual({ confirmed: true, mode: "two_call" });
  });

  it("handles elicitation input_required flow, declines, wrong phrase, and retry requestState validation", async () => {
    const codec = createConfirmationCodec(SECRET_32);
    const server = makeFakeServer(true);
    const args = { poId: "po_777" };
    const ctxInitial = makeCtx({ orgId: TENANT_A.orgId, userId: TENANT_A.userId });

    const initial = await enforceDestructiveConfirmation({
      server,
      ctx: ctxInitial,
      codec,
      tenant: TENANT_A,
      tool: "approve_purchase_order",
      canonicalArgs: args,
      expectedPhrase: "APPROVE po_777",
      actionSummary: "Approve PO po_777",
      fieldLabel: "Confirm",
    });
    expect(initial).toMatchObject({ confirmed: false, outcome: "confirmation_required" });

    // Missing requestState on retry is denied
    const missingState = await enforceDestructiveConfirmation({
      server,
      ctx: makeCtx({
        orgId: TENANT_A.orgId,
        userId: TENANT_A.userId,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "APPROVE po_777" } } },
      }),
      codec,
      tenant: TENANT_A,
      tool: "approve_purchase_order",
      canonicalArgs: args,
      expectedPhrase: "APPROVE po_777",
      actionSummary: "Approve PO po_777",
      fieldLabel: "Confirm",
    });
    expect(missingState).toMatchObject({ confirmed: false, reasonCode: "missing_request_state" });

    const argsDigest = await computeArgsDigest({
      orgId: TENANT_A.orgId,
      userId: TENANT_A.userId,
      tool: "approve_purchase_order",
      args,
    });

    const validState = {
      v: 1,
      orgId: TENANT_A.orgId,
      userId: TENANT_A.userId,
      tool: "approve_purchase_order",
      argsDigest,
      phrase: "APPROVE po_777",
      actionSummary: "Approve PO po_777",
      issuedAt: Date.now(),
    };

    const declined = await enforceDestructiveConfirmation({
      server,
      ctx: makeCtx({
        orgId: TENANT_A.orgId,
        userId: TENANT_A.userId,
        requestState: validState,
        inputResponses: { confirm: { action: "decline", content: {} } },
      }),
      codec,
      tenant: TENANT_A,
      tool: "approve_purchase_order",
      canonicalArgs: args,
      expectedPhrase: "APPROVE po_777",
      actionSummary: "Approve PO po_777",
      fieldLabel: "Confirm",
    });
    expect(declined).toMatchObject({ confirmed: false, reasonCode: "confirmation_declined" });

    const accepted = await enforceDestructiveConfirmation({
      server,
      ctx: makeCtx({
        orgId: TENANT_A.orgId,
        userId: TENANT_A.userId,
        requestState: validState,
        inputResponses: { confirm: { action: "accept", content: { confirmText: "APPROVE po_777" } } },
      }),
      codec,
      tenant: TENANT_A,
      tool: "approve_purchase_order",
      canonicalArgs: args,
      expectedPhrase: "APPROVE po_777",
      actionSummary: "Approve PO po_777",
      fieldLabel: "Confirm",
    });
    expect(accepted).toEqual({ confirmed: true, mode: "elicitation" });
  });

  it("blocks all 3xx CIMD redirects except 304 and preserves 200 responses", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      await expect(
        fetchCimdWithGuard(
          async () => new Response(null, { status, headers: { Location: "https://evil.example" } }),
          "https://client.example/meta.json",
        ),
      ).rejects.toThrow(/refused HTTP redirect/);
    }

    const ok200 = await fetchCimdWithGuard(
      async () => new Response('{"client_name":"Claude"}', { status: 200 }),
      "https://client.example/meta.json",
    );
    expect(ok200.status).toBe(200);

    const ok304 = await fetchCimdWithGuard(
      async () => new Response(null, { status: 304 }),
      "https://client.example/meta.json",
    );
    expect(ok304.status).toBe(304);
  });

  it("validates array audiences, trailing slashes, and missing claims on JWT tokens", () => {
    const now = 1_750_000_000;
    const origin = "https://learn-mcp-step-21.sunaina-capstone.workers.dev";

    const arrayAudOk = validateVerifiedJwtClaims(
      { iss: `${origin}/`, aud: ["https://other.example", `${origin}/mcp/`], exp: now + 120 },
      origin,
      now,
    );
    expect(arrayAudOk.ok).toBe(true);

    const missingExp = validateVerifiedJwtClaims(
      { iss: origin, aud: `${origin}/mcp` },
      origin,
      now,
    );
    expect(missingExp).toMatchObject({ ok: false, status: 401 });

    const emptyAud = validateVerifiedJwtClaims(
      { iss: origin, aud: [], exp: now + 120 },
      origin,
      now,
    );
    expect(emptyAud).toMatchObject({ ok: false, status: 401 });
  });

  it("redacts multiple secret formats cleanly and renders valid login/consent HTML pages", () => {
    const clean = redactSecrets("token=cfut_12345 CONFIRMATION_SECRET=my_hidden_key_value", ["my_hidden_key_value"]);
    expect(clean).not.toContain("my_hidden_key_value");

    const loginHtml = renderLoginPage();
    expect(loginHtml.toLowerCase()).toContain("<!doctype html>");
    expect(loginHtml).toContain("/api/auth/");

    const consentHtml = renderConsentPage();
    expect(consentHtml.toLowerCase()).toContain("<!doctype html>");
    expect(consentHtml).toContain("Stockroom Inventory");
  });
});
