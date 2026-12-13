import { env, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import initSql from "../migrations/0001_init.sql?raw";
import { cosineSimilarity, deterministicTestEmbed } from "../src/embeddings";
import { processInventoryImportBatchMessage } from "../src/imports";
import { getUserStateStub } from "../src/user-state";

interface MockSupplier { org_id: string; supplier_id: string; supplier_name: string; contact_name: string; email: string; phone: string; lead_time_days: number; payment_terms: string; is_active: boolean; }
interface MockProduct { org_id: string; product_id: string; sku: string; product_name: string; category_name: string; unit_label: string; supplier_id: string; unit_cost_cents: number; reorder_point: number; reorder_qty: number; is_active: boolean; }
interface MockMovement { org_id: string; movement_id: string; product_id: string; movement_type: string; delta_qty: number; reference_id: string; note: string; created_by: string; }
interface MockPo { org_id: string; po_id: string; supplier_id: string; status: string; total_cents: number; notes: string; requested_by: string; approved_by: string | null; workflow_instance_id: string | null; reminder_sent_at: string | null; created_at: string; approved_at: string | null; received_at: string | null; }
interface MockPoLine { org_id: string; po_id: string; line_num: number; product_id: string; qty_ordered: number; unit_cost_cents: number; qty_received: number; }
interface MockImport { org_id: string; import_id: string; status: string; total_rows: number; applied_rows: number; failed_rows: number; error_summary: string; created_at: string; completed_at: string | null; }
interface MockImportErr { org_id: string; import_id: string; row_num: number; sku: string; error_message: string; }

const store = {
  suppliers: [] as MockSupplier[],
  products: [] as MockProduct[],
  movements: [] as MockMovement[],
  pos: [] as MockPo[],
  poLines: [] as MockPoLine[],
  imports: [] as MockImport[],
  importErrs: [] as MockImportErr[],
  settingsByOrg: new Map<string, { currency: string; fiscal_year_start_month: number; po_approval_threshold_cents: number }>(),
  passages: [] as Array<{ org_id: string; document_id: string; title: string; line: number; content: string; embedding: number[] }>,
  audits: [] as Array<{ org_id: string; audit_id: string; actor_id: string; actor_type: string; role: string; tool_name: string; request_id: string; outcome: string; reason_code: string; duration_ms: number; created_at: string }>,
};

function parseVectorLiteral(lit: string): number[] {
  return JSON.parse(lit) as number[];
}

vi.mock("pg", () => {
  class MockPgClient {
    private activeOrg = "";
    on() {}
    async connect() {}
    async end() {}
    async query(sql: string, params: unknown[] = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      if (q === "BEGIN" || q === "COMMIT" || q === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (q.includes("set_config('app.tenant_id'")) {
        this.activeOrg = String(params[0] ?? "");
        return { rows: [], rowCount: 1 };
      }

      const org = this.activeOrg;

      if (q.includes("FROM public.company_settings WHERE org_id = $1")) {
        const s = store.settingsByOrg.get(org) ?? { currency: "USD", fiscal_year_start_month: 1, po_approval_threshold_cents: 50000 };
        return { rows: [{ ...s, po_approval_threshold_cents: String(s.po_approval_threshold_cents) }], rowCount: 1 };
      }

      if (q.startsWith("INSERT INTO public.company_settings")) {
        store.settingsByOrg.set(org, {
          currency: String(params[1]),
          fiscal_year_start_month: Number(params[2]),
          po_approval_threshold_cents: Number(params[3]),
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.includes("FROM public.suppliers WHERE org_id = $1 AND supplier_id = $2")) {
        const rows = store.suppliers.filter((s) => s.org_id === org && s.supplier_id === String(params[1]));
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.suppliers WHERE org_id = $1")) {
        const rows = store.suppliers.filter((s) => s.org_id === org);
        return { rows, rowCount: rows.length };
      }

      if (q.startsWith("INSERT INTO public.suppliers")) {
        store.suppliers.push({
          org_id: org,
          supplier_id: String(params[1]),
          supplier_name: String(params[2]),
          contact_name: String(params[3]),
          email: String(params[4]),
          phone: String(params[5]),
          lead_time_days: Number(params[6]),
          payment_terms: String(params[7]),
          is_active: true,
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.includes("FROM public.products p JOIN public.suppliers s")) {
        let rows = store.products
          .filter((p) => p.org_id === org && p.is_active)
          .map((p) => {
            const sup = store.suppliers.find((s) => s.org_id === org && s.supplier_id === p.supplier_id)!;
            const onHand = store.movements
              .filter((m) => m.org_id === org && m.product_id === p.product_id)
              .reduce((sum, m) => sum + m.delta_qty, 0);
            return {
              ...p,
              supplier_name: sup.supplier_name,
              unit_cost_cents: String(p.unit_cost_cents),
              on_hand_qty: String(onHand),
            };
          });
        if (q.includes("p.supplier_id = $")) {
          rows = rows.filter((r) => r.supplier_id === String(params[1]));
        }
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.products WHERE org_id = $1 AND product_id = ANY")) {
        const ids = (params[1] as string[]) ?? [];
        const rows = store.products
          .filter((p) => p.org_id === org && ids.includes(p.product_id))
          .map((p) => ({ ...p, unit_cost_cents: String(p.unit_cost_cents) }));
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.products WHERE org_id = $1 AND product_id = $2")) {
        const rows = store.products.filter((p) => p.org_id === org && p.product_id === String(params[1]));
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.products WHERE org_id = $1 AND sku = $2")) {
        const rows = store.products.filter((p) => p.org_id === org && p.sku === String(params[1]));
        return { rows, rowCount: rows.length };
      }

      if (q.startsWith("INSERT INTO public.products")) {
        const pid = String(params[1]);
        const idx = store.products.findIndex((p) => p.org_id === org && p.sku === String(params[2]));
        const next: MockProduct = {
          org_id: org,
          product_id: pid,
          sku: String(params[2]),
          product_name: String(params[3]),
          category_name: "General",
          unit_label: "unit",
          supplier_id: String(params[4]),
          unit_cost_cents: Number(params[5]),
          reorder_point: Number(params[6]),
          reorder_qty: Number(params[7]),
          is_active: true,
        };
        if (idx >= 0) store.products[idx] = next;
        else store.products.push(next);
        return { rows: [], rowCount: 1 };
      }

      if (q.startsWith("SELECT COALESCE(SUM(delta_qty), 0)")) {
        const onHand = store.movements
          .filter((m) => m.org_id === org && m.product_id === String(params[1]))
          .reduce((sum, m) => sum + m.delta_qty, 0);
        return { rows: [{ on_hand: String(onHand) }], rowCount: 1 };
      }

      if (q.startsWith("INSERT INTO public.stock_movements")) {
        const movType = q.includes("'opening'") ? "opening" : q.includes("'receipt'") ? "receipt" : String(params[3]);
        const delta = q.includes("'opening'") ? Number(params[3]) : q.includes("'receipt'") ? Number(params[3]) : Number(params[4]);
        store.movements.push({
          org_id: org,
          movement_id: String(params[1]),
          product_id: String(params[2]),
          movement_type: movType,
          delta_qty: delta,
          reference_id: "",
          note: "",
          created_by: String(params[params.length - 1] ?? "user"),
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.startsWith("INSERT INTO public.purchase_orders")) {
        store.pos.push({
          org_id: org,
          po_id: String(params[1]),
          supplier_id: String(params[2]),
          status: String(params[3]),
          total_cents: Number(params[4]),
          notes: String(params[5]),
          requested_by: String(params[6]),
          approved_by: params[7] ? String(params[7]) : null,
          workflow_instance_id: null,
          reminder_sent_at: null,
          created_at: new Date().toISOString(),
          approved_at: params[8] ? String(params[8]) : null,
          received_at: null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.startsWith("INSERT INTO public.purchase_order_lines")) {
        store.poLines.push({
          org_id: org,
          po_id: String(params[1]),
          line_num: Number(params[2]),
          product_id: String(params[3]),
          qty_ordered: Number(params[4]),
          unit_cost_cents: Number(params[5]),
          qty_received: 0,
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.includes("FROM public.purchase_orders po JOIN public.suppliers s") && q.includes("po.po_id = $2")) {
        const po = store.pos.find((p) => p.org_id === org && p.po_id === String(params[1]));
        if (!po) return { rows: [], rowCount: 0 };
        const sup = store.suppliers.find((s) => s.org_id === org && s.supplier_id === po.supplier_id)!;
        return {
          rows: [{ ...po, supplier_name: sup.supplier_name, payment_terms: sup.payment_terms, lead_time_days: sup.lead_time_days, total_cents: String(po.total_cents) }],
          rowCount: 1,
        };
      }

      if (q.includes("FROM public.purchase_orders po JOIN public.suppliers s")) {
        const rows = store.pos
          .filter((p) => p.org_id === org && (!params[1] || p.status === String(params[1])))
          .map((p) => {
            const sup = store.suppliers.find((s) => s.org_id === org && s.supplier_id === p.supplier_id)!;
            return { ...p, supplier_name: sup.supplier_name, total_cents: String(p.total_cents) };
          });
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.purchase_order_lines pol")) {
        const rows = store.poLines
          .filter((l) => l.org_id === org && l.po_id === String(params[1]))
          .map((l) => {
            const prod = store.products.find((p) => p.org_id === org && p.product_id === l.product_id)!;
            return { ...l, sku: prod.sku, product_name: prod.product_name, unit_cost_cents: String(l.unit_cost_cents) };
          });
        return { rows, rowCount: rows.length };
      }

      if (q.startsWith("UPDATE public.purchase_orders SET status = $3")) {
        const po = store.pos.find((p) => p.org_id === org && p.po_id === String(params[1]));
        if (po) {
          po.status = String(params[2]);
          po.approved_by = String(params[3]);
          if (po.status === "approved") po.approved_at = new Date().toISOString();
        }
        return { rows: [], rowCount: po ? 1 : 0 };
      }

      if (q.startsWith("UPDATE public.purchase_orders SET status = 'received'")) {
        const po = store.pos.find((p) => p.org_id === org && p.po_id === String(params[1]));
        if (po) {
          po.status = "received";
          po.received_at = new Date().toISOString();
        }
        return { rows: [], rowCount: po ? 1 : 0 };
      }

      if (q.startsWith("UPDATE public.purchase_order_lines SET qty_received = qty_ordered")) {
        for (const l of store.poLines) {
          if (l.org_id === org && l.po_id === String(params[1])) l.qty_received = l.qty_ordered;
        }
        return { rows: [], rowCount: 1 };
      }

      if (q.includes("FROM public.purchase_orders WHERE org_id = $1 GROUP BY status")) {
        const groups = new Map<string, { cnt: number; spend: number }>();
        for (const po of store.pos.filter((p) => p.org_id === org)) {
          const cur = groups.get(po.status) ?? { cnt: 0, spend: 0 };
          cur.cnt += 1;
          cur.spend += po.total_cents;
          groups.set(po.status, cur);
        }
        return {
          rows: [...groups.entries()].map(([status, g]) => ({ status, cnt: String(g.cnt), spend_cents: String(g.spend) })),
          rowCount: groups.size,
        };
      }

      if (q.includes("FROM public.suppliers s LEFT JOIN public.purchase_orders")) {
        const rows = store.suppliers
          .filter((s) => s.org_id === org)
          .map((s) => {
            const matching = store.pos.filter((p) => p.org_id === org && p.supplier_id === s.supplier_id && p.status !== "rejected" && p.status !== "cancelled");
            return {
              supplier_id: s.supplier_id,
              supplier_name: s.supplier_name,
              po_count: String(matching.length),
              total_cents: String(matching.reduce((sum, p) => sum + p.total_cents, 0)),
            };
          });
        return { rows, rowCount: rows.length };
      }

      if (q.includes("FROM public.policy_passages pp")) {
        const qVec = parseVectorLiteral(String(params[0]));
        const scored = store.passages
          .filter((p) => p.org_id === org)
          .map((p) => ({
            document_id: p.document_id,
            document_title: p.title,
            line: p.line,
            content: p.content,
            similarity: Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, Number(params[2] ?? 3));
        return { rows: scored, rowCount: scored.length };
      }

      if (q.startsWith("INSERT INTO public.inventory_imports")) {
        store.imports.push({
          org_id: org,
          import_id: String(params[1]),
          status: "queued",
          total_rows: Number(params[2]),
          applied_rows: 0,
          failed_rows: 0,
          error_summary: "",
          created_at: new Date().toISOString(),
          completed_at: null,
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.includes("FROM public.inventory_imports WHERE org_id = $1 AND import_id = $2")) {
        const imp = store.imports.find((i) => i.org_id === org && i.import_id === String(params[1]));
        return imp ? { rows: [imp], rowCount: 1 } : { rows: [], rowCount: 0 };
      }

      if (q.includes("FROM public.inventory_imports WHERE org_id = $1 ORDER BY")) {
        const rows = store.imports.filter((i) => i.org_id === org);
        return { rows, rowCount: rows.length };
      }

      if (q.startsWith("INSERT INTO public.inventory_import_errors")) {
        store.importErrs.push({
          org_id: org,
          import_id: String(params[1]),
          row_num: Number(params[2]),
          sku: String(params[3]),
          error_message: String(params[4]),
        });
        return { rows: [], rowCount: 1 };
      }

      if (q.includes("FROM public.inventory_import_errors")) {
        const rows = store.importErrs.filter((e) => e.org_id === org && e.import_id === String(params[1]));
        return { rows, rowCount: rows.length };
      }

      if (q.startsWith("UPDATE public.inventory_imports SET applied_rows")) {
        const imp = store.imports.find((i) => i.org_id === org && i.import_id === String(params[1]));
        if (imp) {
          imp.applied_rows += Number(params[2]);
          imp.failed_rows += Number(params[3]);
          if (imp.applied_rows + imp.failed_rows >= imp.total_rows) {
            imp.status = "completed";
            imp.completed_at = new Date().toISOString();
          }
        }
        return { rows: imp ? [imp] : [], rowCount: imp ? 1 : 0 };
      }

      if (q.startsWith("INSERT INTO public.audit_logs")) {
        store.audits.push({
          org_id: org,
          audit_id: String(params[0]),
          actor_id: String(params[2]),
          actor_type: String(params[3]),
          role: String(params[4]),
          tool_name: String(params[5]),
          request_id: String(params[6]),
          outcome: String(params[7]),
          reason_code: String(params[8]),
          duration_ms: Number(params[9]),
          created_at: new Date().toISOString(),
        });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockPgClient };
});

function base64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function mintOAuthToken(email: string, name: string): Promise<{ token: string; orgId: string; userId: string }> {
  const signup = await SELF.fetch("http://localhost/api/auth/sign-up/email", {
    method: "POST",
    headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ name, email, password: "Password123!" }),
  });
  expect(signup.status).toBe(200);
  const cookie = (signup.headers.get("set-cookie") ?? "")
    .split(/,(?=\s*[^;=]+=[^;]+)/)
    .map((p) => p.split(";")[0]?.trim())
    .filter(Boolean)
    .join("; ");

  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const regRes = await SELF.fetch("http://localhost/api/auth/oauth2/register", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Vitest MCP Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
  expect([200, 201]).toContain(regRes.status);
  const client = (await regRes.json()) as { client_id: string };

  const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64Url(verifierBytes);
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));

  const authUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", "openid profile email inventory:read inventory:write org:admin");
  authUrl.searchParams.set("state", crypto.randomUUID());
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", "http://localhost/mcp");

  const authRes = await SELF.fetch(authUrl.toString(), {
    method: "GET",
    headers: { Host: "localhost", Cookie: cookie },
    redirect: "manual",
  });
  const loc = authRes.headers.get("location") ?? "";
  let callbackUrl: URL;
  if (loc.includes("/consent")) {
    const consentQuery = new URL(loc, "http://localhost").search.slice(1);
    const consentRes = await SELF.fetch("http://localhost/api/auth/oauth2/consent", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
    });
    const consentData = (await consentRes.json()) as { url: string };
    callbackUrl = new URL(consentData.url);
  } else {
    callbackUrl = new URL(loc);
  }

  const code = callbackUrl.searchParams.get("code")!;
  const tokRes = await SELF.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: "http://localhost/mcp",
    }).toString(),
  });
  const tokJson = (await tokRes.json()) as { access_token: string };

  const memberRow = await env.DB.prepare(
    `SELECT m.organizationId AS orgId, u.id AS userId FROM member m JOIN user u ON u.id = m.userId WHERE u.email = ? LIMIT 1`,
  )
    .bind(email)
    .first<{ orgId: string; userId: string }>();

  return { token: tokJson.access_token, orgId: memberRow!.orgId, userId: memberRow!.userId };
}

async function callMcp(body: unknown, token?: string) {
  const res = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const raw = await res.text();
    const line = raw.split("\n").find((l) => l.startsWith("data: "));
    return { status: res.status, data: JSON.parse(line!.slice("data: ".length)) };
  }
  return { status: res.status, data: await res.json() };
}

describe("Stockroom Inventory End-to-End MCP App", () => {
  let token = "";
  let orgId = "";
  let userId = "";

  beforeAll(async () => {
    for (const stmt of initSql.split(/;\s*\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
    const auth = await mintOAuthToken("manager@stockroom-test.pk", "Tariq Owner");
    token = auth.token;
    orgId = auth.orgId;
    userId = auth.userId;
  });

  beforeEach(() => {
    store.suppliers = [
      { org_id: orgId, supplier_id: "sup_indus", supplier_name: "Indus Agro", contact_name: "Tariq", email: "orders@indus.pk", phone: "", lead_time_days: 3, payment_terms: "Net-15", is_active: true },
    ];
    store.products = [
      { org_id: orgId, product_id: "prod_rice", sku: "SKU-RICE-5", product_name: "Basmati Rice 5kg", category_name: "Grains", unit_label: "bag", supplier_id: "sup_indus", unit_cost_cents: 1000, reorder_point: 20, reorder_qty: 40, is_active: true },
      { org_id: orgId, product_id: "prod_oil", sku: "SKU-OIL-1", product_name: "Sunflower Oil 1L", category_name: "Oils", unit_label: "bottle", supplier_id: "sup_indus", unit_cost_cents: 300, reorder_point: 10, reorder_qty: 30, is_active: true },
    ];
    store.movements = [
      { org_id: orgId, movement_id: "m1", product_id: "prod_rice", movement_type: "opening", delta_qty: 12, reference_id: "", note: "", created_by: userId },
      { org_id: orgId, movement_id: "m2", product_id: "prod_oil", movement_type: "opening", delta_qty: 25, reference_id: "", note: "", created_by: userId },
    ];
    store.pos = [];
    store.poLines = [];
    store.imports = [];
    store.importErrs = [];
    store.settingsByOrg.set(orgId, { currency: "USD", fiscal_year_start_month: 1, po_approval_threshold_cents: 50000 });
    const [vRet, vSla] = deterministicTestEmbed([
      "Damaged or leaking cooking oil tins reported within 48 hours receive a 100% credit note.",
      "High-value purchase orders above $500 require manager sign-off.",
    ]);
    store.passages = [
      { org_id: orgId, document_id: "returns-and-damage.md", title: "Returns Policy", line: 3, content: "Damaged or leaking cooking oil tins reported within 48 hours receive a 100% credit note.", embedding: vRet! },
      { org_id: orgId, document_id: "delivery-sla.md", title: "Delivery SLA", line: 4, content: "High-value purchase orders above $500 require manager sign-off.", embedding: vSla! },
    ];
  });

  it("enforces OAuth authentication, exposes inventory scopes & 4 UI widget resources", async () => {
    const unauth = await callMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(unauth.status).toBe(401);

    const prm = await SELF.fetch("http://localhost/.well-known/oauth-protected-resource/mcp");
    expect(prm.status).toBe(200);
    const prmJson = (await prm.json()) as { scopes_supported?: string[] };
    expect(prmJson.scopes_supported).toContain("inventory:read");
    expect(prmJson.scopes_supported).toContain("inventory:write");

    const resList = await callMcp({ jsonrpc: "2.0", id: 2, method: "resources/list" }, token);
    const uris = (resList.data.result.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(uris).toContain("ui://stockroom/stock-table.html");
    expect(uris).toContain("ui://stockroom/reorder-form.html");
    expect(uris).toContain("ui://stockroom/po-card.html");
    expect(uris).toContain("ui://stockroom/dashboard.html");
  });

  it("computes accurate live stock, lowStockCount badge, stock movements, and dashboard KPIs", async () => {
    const stockRes = await callMcp({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "list_stock", arguments: {} },
    }, token);
    const stock = stockRes.data.result.structuredContent as {
      totalSkus: number;
      lowStockCount: number;
      items: Array<{ sku: string; onHandQty: number; belowReorder: boolean }>;
    };
    expect(stock.totalSkus).toBe(2);
    expect(stock.lowStockCount).toBe(1); // Only Basmati Rice (12 <= 20)
    expect(stock.items.filter((i) => i.belowReorder).length).toBe(stock.lowStockCount);

    // Overdraft negative stock must be rejected
    const badMove = await callMcp({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "record_stock_movement", arguments: { productId: "prod_rice", movementType: "sale", deltaQty: -99 } },
    }, token);
    expect(badMove.data.result.isError).toBe(true);

    // Valid receipt raises Basmati Rice from 12 -> 32 (above reorder point 20)
    const goodMove = await callMcp({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "record_stock_movement", arguments: { productId: "prod_rice", movementType: "receipt", deltaQty: 20 } },
    }, token);
    expect(goodMove.data.result.isError).not.toBe(true);

    const dashRes = await callMcp({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "get_inventory_dashboard", arguments: {} },
    }, token);
    const dash = dashRes.data.result.structuredContent as { lowStockCount: number; totalUnitsOnHand: number };
    expect(dash.lowStockCount).toBe(0);
    expect(dash.totalUnitsOnHand).toBe(57); // 32 + 25
  });

  it("creates high-value POs as pending_approval, enforces sealed confirmation to approve, and posts receipt movements", async () => {
    // 60 * $10 = $600 > $500 threshold -> pending_approval
    const createPo = await callMcp({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "create_purchase_order",
        arguments: {
          supplierId: "sup_indus",
          items: [{ productId: "prod_rice", quantity: 60 }],
        },
      },
    }, token);
    const poPayload = createPo.data.result.structuredContent as {
      requiresApproval: boolean;
      purchaseOrder: { poId: string; status: string };
    };
    expect(poPayload.requiresApproval).toBe(true);
    expect(poPayload.purchaseOrder.status).toBe("pending_approval");
    const poId = poPayload.purchaseOrder.poId;

    // First approve call returns sealed confirmationToken
    const challengeRes = await callMcp({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "approve_purchase_order", arguments: { poId } },
    }, token);
    const challenge = challengeRes.data.result.structuredContent as {
      confirmationToken: string;
      expectedConfirmText: string;
    };
    expect(challenge.expectedConfirmText).toBe(`APPROVE ${poId}`);

    // Second call with sealed token + phrase approves PO
    const approveRes = await callMcp({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "approve_purchase_order",
        arguments: {
          poId,
          confirmationToken: challenge.confirmationToken,
          confirmText: challenge.expectedConfirmText,
        },
      },
    }, token);
    expect(approveRes.data.result.isError).not.toBe(true);
    expect(store.pos.find((p) => p.po_id === poId)?.status).toBe("approved");

    // Receive delivery appends +60 receipt into stock_movements
    const receiveRes = await callMcp({
      jsonrpc: "2.0",
      id: 23,
      method: "tools/call",
      params: { name: "receive_po_delivery", arguments: { poId } },
    }, token);
    expect(receiveRes.data.result.isError).not.toBe(true);
    expect(store.pos.find((p) => p.po_id === poId)?.status).toBe("received");
  });

  it("supports DO PO drafts with 24h TTL alarms, pgvector cited/abstained policy search, and queued CSV imports", async () => {
    const addDraft = await callMcp({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "add_to_po_draft", arguments: { supplierId: "sup_indus", items: [{ productId: "prod_oil", quantity: 15 }] } },
    }, token);
    expect(addDraft.data.result.isError).not.toBe(true);

    const stub = getUserStateStub(env.USER_STATE, { orgId, userId });
    await runDurableObjectAlarm(stub);
    expect(await stub.getDraft()).toBeNull();

    // Grounded pgvector search cites documentId:line; unrelated query abstains
    const hitRes = await callMcp({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "search_supplier_policy", arguments: { query: "damaged leaking oil tins refund" } },
    }, token);
    const hit = hitRes.data.result.structuredContent as { abstained: boolean; passages: Array<{ citation: string }> };
    expect(hit.abstained).toBe(false);
    expect(hit.passages[0]?.citation).toBe("returns-and-damage.md:3");

    const missRes = await callMcp({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "search_supplier_policy", arguments: { query: "employee vacation flights policy" } },
    }, token);
    const miss = missRes.data.result.structuredContent as { abstained: boolean };
    expect(miss.abstained).toBe(true);

    // CSV bulk import queues job and records failed rows accurately
    store.imports.push({
      org_id: orgId,
      import_id: "imp_test_1",
      status: "queued",
      total_rows: 2,
      applied_rows: 0,
      failed_rows: 0,
      error_summary: "",
      created_at: new Date().toISOString(),
      completed_at: null,
    });
    const batchOut = await processInventoryImportBatchMessage({
      d1: env.DB,
      routerEnv: { APP_DATABASE_URL: "postgresql://stockroom_app:test@shared-neon.local:5432/neondb" },
      message: {
        kind: "bulk_inventory_import_batch",
        envelope: { orgId, userId, requestId: "req_imp_ok" },
        importId: "imp_test_1",
        batchIndex: 0,
        totalBatches: 1,
        rows: [
          { rowNum: 2, rawLine: "SKU-TEA-1,Assam Tea 1kg,sup_indus,8.50,15,30,22" },
          { rowNum: 3, rawLine: "SKU-BAD,Broken Row,sup_missing,8.50,15,30,22" },
        ],
      },
    });
    expect(batchOut.applied).toBe(1);
    expect(batchOut.failed).toBe(1);
  });
});
