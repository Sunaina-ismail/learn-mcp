import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import initSql from "../migrations/0001_init.sql?raw";
import { fetchCimdWithGuard } from "../src/auth";

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string | null;
  result?: {
    tools?: Array<{ name: string }>;
    resources?: Array<{ uri: string; name: string }>;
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

describe("learn-mcp-step-04 Better Auth + D1 + per-user isolation + RBAC", () => {
  beforeAll(async () => {
    const statements = initSql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await env.DB.prepare(stmt).run();
    }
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

  it("isolates notes per user/company and enforces admin-only list_company_members", async () => {
    // Register a public OAuth client via DCR fallback.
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

    // Sign up Alice (gets personal company as owner) and Bob (gets his own personal company as owner).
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

    // Alice creates a private note.
    const created = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "create_note",
          arguments: {
            customer: "Karachi Foods",
            category: "pricing",
            priority: "high",
            content: "Confidential margin quote for Alice only.",
          },
        },
      },
      alice.token,
    );
    expect(created.status).toBe(200);
    const aliceNoteId = (created.data.result?.structuredContent?.note as { id: string }).id;

    // Bob cannot see Alice's note via list_notes, get_note, or resources/list.
    const bobList = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "list_notes", arguments: {} },
      },
      bob.token,
    );
    expect(bobList.status).toBe(200);
    expect(bobList.data.result?.structuredContent?.count).toBe(0);

    const bobGet = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "get_note", arguments: { id: aliceNoteId } },
      },
      bob.token,
    );
    expect(bobGet.status).toBe(200);
    expect(bobGet.data.result?.isError).toBe(true);

    const bobResources = await mcpPost(
      { jsonrpc: "2.0", id: 13, method: "resources/list" },
      bob.token,
    );
    expect(bobResources.status).toBe(200);
    expect(bobResources.data.result?.resources ?? []).toHaveLength(0);

    // Alice (owner/admin) can call list_company_members.
    const aliceMembers = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "list_company_members", arguments: {} },
      },
      alice.token,
    );
    expect(aliceMembers.status).toBe(200);
    expect(aliceMembers.data.result?.isError).not.toBe(true);
    const members = aliceMembers.data.result?.structuredContent?.members as Array<{
      email: string;
      role: string;
    }>;
    expect(members.some((m) => m.email === "alice@karachifoods.pk")).toBe(true);

    // Demote Bob to "member" in D1 -> list_company_members must return 403-style error immediately.
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE userId IN (SELECT id FROM user WHERE email = ?)`).bind("bob@lahoretraders.pk").run();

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

    // Remove Bob from the organization in D1 -> his still-valid token is rejected with 403 on /mcp.
    await env.DB.prepare(`DELETE FROM member WHERE userId IN (SELECT id FROM user WHERE email = ?)`).bind("bob@lahoretraders.pk").run();

    const bobAfterRemoval = await mcpPost(
      {
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "list_notes", arguments: {} },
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
