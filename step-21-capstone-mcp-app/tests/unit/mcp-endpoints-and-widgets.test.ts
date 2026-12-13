import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import prompts from "../../evals/prompts.json";
import initSql from "../../migrations/0001_init.sql?raw";
import { resolveWorkerConnectionString } from "../../src/db";
import {
  INVENTORY_DASHBOARD_HTML,
  PO_CARD_HTML,
  REORDER_FORM_HTML,
  STOCK_TABLE_HTML,
} from "../../src/generated/widgets";

describe("HTTP Auth Gates, RFC 9728 Metadata, Widgets & Prompt Matrix", () => {
  beforeAll(async () => {
    for (const stmt of initSql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
  });

  it("rejects unauthenticated POST /mcp requests with 401 and WWW-Authenticate metadata pointer", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
    expect(wwwAuth.toLowerCase()).toContain("bearer");
    expect(wwwAuth).toContain("oauth-protected-resource");
  });

  it("rejects forged Bearer tokens on POST /mcp with HTTP 401", async () => {
    const res = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer forged.jwt.token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects unauthenticated GET /mcp SSE connections with HTTP 401", async () => {
    const res = await SELF.fetch("https://example.com/mcp", { method: "GET" });
    expect(res.status).toBe(401);
  });

  it("publishes valid RFC 9728 OAuth protected-resource metadata", async () => {
    const res = await SELF.fetch("https://example.com/.well-known/oauth-protected-resource/mcp");
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(json.resource).toBe("https://example.com/mcp");
    expect(Array.isArray(json.authorization_servers)).toBe(true);
    expect(json.scopes_supported).toEqual(
      expect.arrayContaining(["inventory:read", "inventory:write", "org:admin"]),
    );
  });

  it("serves OAuth authorization-server discovery metadata with PKCE S256", async () => {
    const res = await SELF.fetch("https://example.com/.well-known/oauth-authorization-server");
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      code_challenge_methods_supported?: string[];
      authorization_endpoint?: string;
      token_endpoint?: string;
    };
    expect(json.authorization_endpoint).toContain("/api/auth/");
    expect(json.token_endpoint).toContain("/api/auth/");
    expect(json.code_challenge_methods_supported).toContain("S256");
  });

  it("serves interactive /login, /consent, and /api/auth/ok endpoints", async () => {
    const login = await SELF.fetch("https://example.com/login");
    expect(login.status).toBe(200);
    expect(login.headers.get("content-type")).toContain("text/html");

    const consent = await SELF.fetch("https://example.com/consent");
    expect(consent.status).toBe(200);
    expect(consent.headers.get("content-type")).toContain("text/html");

    const health = await SELF.fetch("https://example.com/api/auth/ok");
    expect(health.status).toBe(200);
  });

  it("builds all 4 self-contained single-file React MCP App HTML widgets cleanly", () => {
    const bundles = [
      { name: "StockTable", html: STOCK_TABLE_HTML },
      { name: "ReorderForm", html: REORDER_FORM_HTML },
      { name: "PurchaseOrderCard", html: PO_CARD_HTML },
      { name: "InventoryDashboard", html: INVENTORY_DASHBOARD_HTML },
    ];

    for (const bundle of bundles) {
      expect(bundle.html.length).toBeGreaterThan(50_000);
      expect(bundle.html.toLowerCase()).toContain("<!doctype html>");
      expect(bundle.html).not.toContain("better-auth");
      expect(bundle.html).not.toContain("ep-tiny-hat");
    }
  });

  it("resolves HYPERDRIVE connection strings ahead of APP_DATABASE_URL and returns null when unset", () => {
    expect(
      resolveWorkerConnectionString({
        HYPERDRIVE: { connectionString: "postgresql://stockroom_app:pw@hd.local/neondb" },
        APP_DATABASE_URL: "postgresql://stockroom_app:pw@fallback.local/neondb",
      }),
    ).toBe("postgresql://stockroom_app:pw@hd.local/neondb");

    expect(
      resolveWorkerConnectionString({
        APP_DATABASE_URL: "postgresql://stockroom_app:pw@fallback.local/neondb",
      }),
    ).toBe("postgresql://stockroom_app:pw@fallback.local/neondb");

    expect(resolveWorkerConnectionString({})).toBeNull();
  });

  it("verifies all 25 prompts in evals/prompts.json have unique IDs, valid roles, and valid widgets", () => {
    expect(prompts).toHaveLength(25);
    const ids = new Set(prompts.map((p) => p.id));
    expect(ids.size).toBe(25);

    const allowedWidgets = new Set<string | null>([
      "StockTable",
      "ReorderForm",
      "PurchaseOrderCard",
      "InventoryDashboard",
      null,
    ]);
    for (const p of prompts) {
      expect(["staff", "manager"]).toContain(p.role);
      expect(allowedWidgets.has(p.expectedWidget)).toBe(true);
      expect(p.prompt.trim().length).toBeGreaterThan(10);
    }
  });
});
