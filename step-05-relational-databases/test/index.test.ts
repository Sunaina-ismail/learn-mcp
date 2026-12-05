import { neonConfig } from "@neondatabase/serverless";
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import initSql from "../migrations/0001_init.sql?raw";
import { fetchCimdWithGuard } from "../src/auth";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(randomBytes);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return {
    verifier,
    challenge: base64UrlEncode(new Uint8Array(digest)),
  };
}

function extractCookieHeader(res: Response): string {
  const raw = res.headers.get("set-cookie");
  if (!raw) return "";
  return raw
    .split(/,(?=\s*[^;=]+=[^;]+)/)
    .map((part) => part.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");
}

async function signUpAndObtainMcpToken(params: {
  name: string;
  email: string;
  password: string;
  clientId: string;
  redirectUri: string;
}): Promise<{ token: string; cookie: string }> {
  // 1. Sign up the user (triggers databaseHooks.user.create.after -> creates personal company).
  const signupRes = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      Host: "localhost",
      Origin: "http://localhost",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: params.name,
      email: params.email,
      password: params.password,
    }),
  });
  expect(signupRes.status).toBe(200);
  const cookie = extractCookieHeader(signupRes);
  expect(cookie.length).toBeGreaterThan(0);

  // 2. Start OAuth 2.1 Authorization Code + PKCE flow against /api/auth/oauth2/authorize.
  const { verifier, challenge } = await createPkcePair();
  const state = crypto.randomUUID();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", params.clientId);
  authorizeUrl.searchParams.set("redirect_uri", params.redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email notes:read notes:write org:admin");
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authRes = await SELF.fetch(authorizeUrl.toString(), {
    method: "GET",
    headers: {
      Host: "localhost",
      Cookie: cookie,
    },
    redirect: "manual",
  });

  let callbackUrl: URL;
  if (authRes.status === 302) {
    const location = authRes.headers.get("location") ?? "";
    if (location.includes("/consent")) {
      const consentLocation = new URL(location, "http://localhost");
      const oauthQuery = consentLocation.search.startsWith("?")
        ? consentLocation.search.slice(1)
        : "";
      const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
        method: "POST",
        headers: {
          Host: "localhost",
          Origin: "http://localhost",
          "Content-Type": "application/json",
          Cookie: cookie,
        },
        body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
      });
      expect(consentRes.status).toBe(200);
      const consentData = (await consentRes.json()) as { url?: string };
      expect(consentData.url).toBeDefined();
      callbackUrl = new URL(consentData.url!);
    } else {
      callbackUrl = new URL(location);
    }
  } else {
    throw new Error(`Unexpected authorize status ${authRes.status}: ${await authRes.text()}`);
  }

  const code = callbackUrl.searchParams.get("code");
  expect(code).toBeTruthy();

  // 3. Exchange authorization code + PKCE verifier for a resource-bound JWT access token.
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code: code!,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: verifier,
    resource: "http://localhost/mcp",
  });

  const tokenRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: tokenBody.toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  expect(tokenJson.access_token).toBeTruthy();

  return { token: tokenJson.access_token!, cookie };
}

async function mcpPost(
  body: unknown,
  token?: string,
): Promise<{ status: number; headers: Headers; data: JsonRpcResponse }> {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const raw = await response.text();
    const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
    if (!dataLine) {
      throw new Error(`Expected SSE data event, got: ${raw}`);
    }
    return {
      status: response.status,
      headers: response.headers,
      data: JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse,
    };
  }

  return {
    status: response.status,
    headers: response.headers,
    data: (await response.json()) as JsonRpcResponse,
  };
}

interface CapturedNeonQuery {
  query: string;
  params: unknown[];
}

function makeNeonResponse(
  columns: Array<{ name: string; dataTypeID?: number }>,
  rows: Array<Array<string | null>>,
): Response {
  return new Response(
    JSON.stringify({
      fields: columns.map((col) => ({
        name: col.name,
        dataTypeID: col.dataTypeID ?? 25,
      })),
      rows,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("learn-mcp-step-05 Neon 3NF sales tools + Better Auth + D1 + RBAC", () => {
  const capturedQueries: CapturedNeonQuery[] = [];
  let originalFetchFn: typeof neonConfig.fetchFunction;

  beforeAll(async () => {
    const statements = initSql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await env.DB.prepare(stmt).run();
    }
  });

  beforeEach(() => {
    capturedQueries.length = 0;
    originalFetchFn = neonConfig.fetchFunction;
    neonConfig.fetchFunction = async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        query?: string;
        params?: unknown[];
      };
      const query = payload.query ?? "";
      const params = payload.params ?? [];
      capturedQueries.push({ query, params });

      if (query.includes("information_schema.columns")) {
        return makeNeonResponse(
          [
            { name: "table_schema" },
            { name: "table_name" },
            { name: "column_name" },
            { name: "data_type" },
            { name: "is_nullable" },
          ],
          [
            ["public", "customers", "org_id", "text", "NO"],
            ["public", "customers", "customer_id", "text", "NO"],
            ["public", "orders", "org_id", "text", "NO"],
            ["public", "order_items", "unit_price_cents", "integer", "NO"],
            ["staging", "flat_sales", "product_names", "text", "NO"],
          ],
        );
      }

      if (query.includes("pg_catalog.pg_constraint")) {
        return makeNeonResponse(
          [
            { name: "table_schema" },
            { name: "table_name" },
            { name: "constraint_name" },
            { name: "constraint_type" },
            { name: "definition" },
          ],
          [
            [
              "public",
              "customers",
              "customers_pkey",
              "PRIMARY KEY",
              "PRIMARY KEY (org_id, customer_id)",
            ],
            [
              "public",
              "orders",
              "orders_org_id_customer_id_fkey",
              "FOREIGN KEY",
              "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)",
            ],
          ],
        );
      }

      if (query.includes("TO_CHAR(o.order_date, 'YYYY-MM') AS month")) {
        return makeNeonResponse(
          [
            { name: "month" },
            { name: "order_count", dataTypeID: 23 },
            { name: "units_sold", dataTypeID: 23 },
            { name: "revenue_usd", dataTypeID: 701 },
          ],
          [["2026-10", "2", "78", "576"]],
        );
      }

      if (query.includes("historical_revenue_usd")) {
        return makeNeonResponse(
          [
            { name: "product_id" },
            { name: "product_name" },
            { name: "min_sold_price_usd", dataTypeID: 701 },
            { name: "max_sold_price_usd", dataTypeID: 701 },
            { name: "current_catalog_price_usd", dataTypeID: 701 },
            { name: "historical_revenue_usd", dataTypeID: 701 },
            { name: "if_repriced_at_current_usd", dataTypeID: 701 },
          ],
          [["prod_oil_1l", "Sunflower Oil 1L", "8.5", "9", "9", "1195", "1215"]],
        );
      }

      if (query.includes("AS layer")) {
        return makeNeonResponse(
          [
            { name: "table_name" },
            { name: "layer" },
            { name: "row_count", dataTypeID: 23 },
          ],
          [
            ["staging.flat_sales", "unnormalized", "24"],
            ["public.orders", "3NF", "24"],
            ["public.order_items", "3NF", "30"],
          ],
        );
      }

      if (query.includes("product_names LIKE")) {
        return makeNeonResponse(
          [
            { name: "row_num", dataTypeID: 23 },
            { name: "order_id" },
            { name: "product_names" },
            { name: "quantities" },
            { name: "unit_prices_cents" },
          ],
          [
            [
              "1",
              "ord_2025_1201",
              "Basmati Rice 5kg, Sunflower Oil 1L",
              "10, 15",
              "1250, 850",
            ],
          ],
        );
      }

      if (query.includes("DISTINCT fs.customer_city")) {
        return makeNeonResponse(
          [
            { name: "customer_id" },
            { name: "customer_name" },
            { name: "flat_cities_found", dataTypeID: 1009 },
            { name: "distinct_city_count", dataTypeID: 23 },
            { name: "canonical_3nf_city" },
          ],
          [["cust_karachi_foods", "Karachi Foods", "{Karachi,Lahore}", "2", "Karachi"]],
        );
      }

      if (query.includes("canonical_current_price_cents")) {
        return makeNeonResponse(
          [
            { name: "product_id" },
            { name: "product_name" },
            { name: "historical_prices_cents", dataTypeID: 1007 },
            { name: "canonical_current_price_cents", dataTypeID: 23 },
          ],
          [["prod_oil_1l", "Sunflower Oil 1L", "{850,875,900}", "900"]],
        );
      }

      return makeNeonResponse([{ name: "ok" }], []);
    };
  });

  afterEach(() => {
    neonConfig.fetchFunction = originalFetchFn;
  });

  it("rejects unauthenticated /mcp calls with 401 and exposes OAuth + CIMD metadata", async () => {
    const unauth = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain("resource_metadata");

    const prmRes = await SELF.fetch(
      "http://localhost/.well-known/oauth-protected-resource/mcp",
      { headers: { Host: "localhost" } },
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe("http://localhost/mcp");
    expect(prm.authorization_servers.length).toBeGreaterThan(0);

    const asRes = await SELF.fetch(
      "http://localhost/.well-known/oauth-authorization-server",
      { headers: { Host: "localhost" } },
    );
    expect(asRes.status).toBe(200);
    const asMeta = (await asRes.json()) as {
      registration_endpoint?: string;
      client_id_metadata_document_supported?: boolean;
    };
    expect(asMeta.registration_endpoint).toContain("/oauth2/register");
    expect(asMeta.client_id_metadata_document_supported).toBe(true);
  });

  it("exposes read-only Neon sales tools scoped strictly to the caller org_id and enforces RBAC", async () => {
    const redirectUri = "https://claude.ai/api/mcp/auth_callback";
    const dcrRes = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_name: "Test MCP Client",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(dcrRes.status).toBe(201);
    const dcrJson = (await dcrRes.json()) as { client_id: string };
    const clientId = dcrJson.client_id;

    const alice = await signUpAndObtainMcpToken({
      name: "Alice Admin",
      email: "alice@karachifoods.pk",
      password: "Password123!",
      clientId,
      redirectUri,
    });

    const bob = await signUpAndObtainMcpToken({
      name: "Bob Rep",
      email: "bob@lahoretraders.pk",
      password: "Password123!",
      clientId,
      redirectUri,
    });

    const aliceMembership = await env.DB.prepare(
      `SELECT m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ?`,
    )
      .bind("alice@karachifoods.pk")
      .first<{ orgId: string }>();
    const bobMembership = await env.DB.prepare(
      `SELECT m.organizationId AS orgId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ?`,
    )
      .bind("bob@lahoretraders.pk")
      .first<{ orgId: string }>();

    expect(aliceMembership?.orgId).toBeTruthy();
    expect(bobMembership?.orgId).toBeTruthy();
    expect(aliceMembership?.orgId).not.toBe(bobMembership?.orgId);

    // Every registered tool must have readOnlyHint: true.
    const toolList = await mcpPost(
      { jsonrpc: "2.0", id: 10, method: "tools/list" },
      alice.token,
    );
    expect(toolList.status).toBe(200);
    const tools = toolList.data.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }

    // 1. describe_schema returns schema columns, constraints, and copy-on-purpose note.
    const schemaRes = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "describe_schema", arguments: {} },
      },
      alice.token,
    );
    expect(schemaRes.status).toBe(200);
    expect(schemaRes.data.result?.isError).not.toBe(true);
    const notes = schemaRes.data.result?.structuredContent?.designNotes as {
      deliberateCopyOnPurpose: string;
    };
    expect(notes.deliberateCopyOnPurpose).toContain("unit_price_cents");

    // 2. answer_business_question binds Alice's verified orgId as $1 and never Bob's orgId.
    capturedQueries.length = 0;
    const questionRes = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "answer_business_question",
          arguments: { question: "monthly_revenue_trend", limit: 6 },
        },
      },
      alice.token,
    );
    expect(questionRes.status).toBe(200);
    expect(questionRes.data.result?.isError).not.toBe(true);
    expect(questionRes.data.result?.structuredContent?.orgId).toBe(
      aliceMembership?.orgId,
    );
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]?.params).toEqual([aliceMembership?.orgId, "6"]);

    // 3. Bob's call is strictly bound to Bob's orgId.
    capturedQueries.length = 0;
    const bobQuestion = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "answer_business_question",
          arguments: { question: "price_drift_comparison" },
        },
      },
      bob.token,
    );
    expect(bobQuestion.status).toBe(200);
    expect(bobQuestion.data.result?.structuredContent?.orgId).toBe(
      bobMembership?.orgId,
    );
    expect(capturedQueries[0]?.params?.[0]).toBe(bobMembership?.orgId);

    // 4. compare_designs highlights multi-product cells and city contradictions with $1 = orgId.
    capturedQueries.length = 0;
    const compareRes = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "compare_designs", arguments: {} },
      },
      alice.token,
    );
    expect(compareRes.status).toBe(200);
    expect(compareRes.data.result?.isError).not.toBe(true);
    expect(capturedQueries.length).toBe(4);
    for (const q of capturedQueries) {
      expect(q.params).toEqual([aliceMembership?.orgId]);
    }

    // 5. Demote Bob to "member" -> list_company_members returns 403-style error.
    await env.DB.prepare(
      `UPDATE member SET role = 'member' WHERE userId IN (SELECT id FROM user WHERE email = ?)`,
    )
      .bind("bob@lahoretraders.pk")
      .run();

    const bobAdminAttempt = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: { name: "list_company_members", arguments: {} },
      },
      bob.token,
    );
    expect(bobAdminAttempt.status).toBe(200);
    expect(bobAdminAttempt.data.result?.isError).toBe(true);
    expect(bobAdminAttempt.data.result?.content?.[0]?.text).toContain("403 Forbidden");

    // 6. Remove Bob from D1 -> /mcp rejects his still-valid token with 403.
    await env.DB.prepare(
      `DELETE FROM member WHERE userId IN (SELECT id FROM user WHERE email = ?)`,
    )
      .bind("bob@lahoretraders.pk")
      .run();

    const bobAfterRemoval = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "describe_schema", arguments: {} },
      },
      bob.token,
    );
    expect(bobAfterRemoval.status).toBe(403);
  });

  it("refuses CIMD redirects (301, 302, 303, 307, 308) and allows 304 Not Modified", async () => {
    const metadataUrl = "https://chatgpt.com/oauth/client.json";

    for (const status of [301, 302, 303, 307, 308]) {
      const mockFetch: typeof fetch = async () =>
        new Response(null, {
          status,
          headers: { Location: "https://evil.example/client.json" },
        });

      await expect(
        fetchCimdWithGuard(metadataUrl, { headers: { Accept: "application/json" } }, mockFetch),
      ).rejects.toThrow(`refused redirect (HTTP ${status})`);
    }

    const notModifiedFetch: typeof fetch = async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      return new Response(null, {
        status: 304,
        headers: { ETag: '"v1"' },
      });
    };

    const res304 = await fetchCimdWithGuard(
      metadataUrl,
      { headers: { "If-None-Match": '"v1"' } },
      notModifiedFetch,
    );
    expect(res304.status).toBe(304);
  });
});
