Live MCP URL: `https://learn-mcp-step-09.sunaina-ismail.workers.dev/mcp`

# Step 09 — Generative UI with MCP Apps (`learn-mcp-step-09`)

Step 09 adds portable interactive React widgets to Stockroom's multi-tenant sales MCP server using the official **MCP Apps (`@modelcontextprotocol/ext-apps`)** extension — built once with React + Vite + `vite-plugin-singlefile` and zero client-specific APIs (`window.openai`, etc.), so the same `ui://` widgets render cleanly inside **Claude** and **ChatGPT**.

---

## 1. Architecture: Fixed Screens Selected by the Model (Lesson 20.10)

In lesson 20.10's three-tier Generative UI spectrum (**fixed**, **composed from approved parts**, **open HTML**), Step 09 implements **fixed, single-purpose React screens** registered as `ui://` HTML resources (`mimeType: "text/html;profile=mcp-app"`), while keeping full text/JSON payloads in every tool response for non-UI fallback:

| Widget & Resource URI | Trigger Tool | What It Renders & Interactive Callbacks |
| --- | --- | --- |
| **`OrdersTable`** (`ui://stockroom/orders-table.html`, 470.7 KiB) | `list_orders` | Status filter pills (`all`, `pending`, `paid`, `shipped`, `delivered`, `cancelled`), sortable/paginated table (`Next Page` via `app.callServerTool("list_orders")`), inline line-item drawer (`app.callServerTool("get_order")`), CSV download (`app.downloadFile`), and `app.sendMessage`. |
| **`SalesChart`** (`ui://stockroom/sales-chart.html`, 468.9 KiB) | `get_sales_summary` | KPI strip + accessible SVG bar chart + live dimension tabs (`By Month`, `By Product`, `By Customer`) switching via `app.callServerTool("get_sales_summary")`. |
| **`OrderForm`** (`ui://stockroom/order-form.html`, 471.1 KiB) | `open_order_form` | Pre-populated strictly with the signed-in company's active customers & active products; lets staff build multi-line orders and call `app.callServerTool("create_order")` in one Postgres transaction, with `BroadcastChannel` supersession guard. |

---

## 2. Portability, CSP Sandbox & Payload Budgeting

- **Self-contained bundles (`scripts/build-widgets.mjs`):** Each React app bundles React 19, `@modelcontextprotocol/ext-apps/react`, CSS custom properties, and widget logic into one standalone HTML document via Vite + `vite-plugin-singlefile` (emitted to `dist/widgets/*.html` and `src/generated/widgets.ts` before deploy). Zero external `<script>` or CDN requests are issued, preventing CSP blank-iframe failures.
- **Host theming & safe areas (`widgets/shared/useStockroomApp.ts`):** Uses `useApp({ autoResize: true })`, `useHostStyles()`, `applyDocumentTheme()`, transparent iframe body background, and `hostContext.safeAreaInsets` so light/dark themes and mobile/desktop layouts adapt across Claude and ChatGPT.
- **Payload budgeting:** `list_orders` enforces a 120,000-character text JSON budget (`budgetOrdersPayload`) with `{ truncated: true }` fallback so host tool-result truncation never breaks widget `JSON.parse`.
- **Two-way server tenant isolation:** Every `app.callServerTool(...)` callback (`list_orders`, `get_order`, `get_sales_summary`, `create_order`) goes back through `requireMcpAuth` → `resolveTenantContext` → `routeForTenant` → `forTenant` (`set_config('app.tenant_id', ...)` + Forced RLS).

---

## 3. Infrastructure & Verification

- **Neon branch:** `step-09` (branched from `step-08`) with dedicated Hyperdrive configs `HYPERDRIVE` (`c642ab8561af46498b6e91414b0ea251`) and `HYPERDRIVE_ENTERPRISE` (`e4822eba0806462caa0f2cc13b6578a8`).

```bash
npm run build:widgets   # Bundles OrdersTable, SalesChart, OrderForm into self-contained HTML
npm run typecheck       # build:widgets + widgets tsc + wrangler types + server tsc
npm test                # Vitest workerd suite (5/5 tests: ui:// MIME + bundles + open_order_form + CIMD isolation)
npm run db:verify-rls   # Real Postgres Forced RLS + 3 Planted Bugs verified on step-09 branch
npm run deploy          # predeploy runs build:widgets, then wrangler deploy
```

---

## 4. Client Portability Notes

- **Claude (web & Desktop):** Renders `ui://stockroom/*.html` via `_meta.ui.resourceUri` with `text/html;profile=mcp-app`; honors `autoResize`, `hostContext.theme`, and `callServerTool`.
- **ChatGPT (custom MCP server):** `registerAppTool` populates both `_meta.ui.resourceUri` and backward-compatible `_meta["ui/resourceUri"]`; standard `ext-apps` hooks work without `window.openai`. If a host client does not render widgets, every tool still returns JSON/text data in `content[0].text`.

---

## 5. Dedicated Auth & Cache Bindings

- **D1 (`DB`):** `learn-mcp-step-09-auth` (`936bce37-1748-4535-b24b-829002c7a18d`)
- **KV (`TENANT_KV`):** `learn-mcp-step-09-kv` (`a102a7041f1547feae7fd79cc6244ab7`)

---

## Reflection

- **Learned:** Building fixed React widgets with the standard `@modelcontextprotocol/ext-apps` APIs and bundling them into self-contained `ui://` HTML files lets one MCP server render tables, charts, and forms cleanly inside both Claude and ChatGPT, while every widget action re-checks tenant membership on the server.
- **Hard:** Keeping widget tool responses small enough for host limits while still returning full fallback text/JSON for clients that do not render interactive screens, and ensuring zero external network calls inside the sandboxed iframe.
- **Next on my own:** Next I will package reusable workflows as MCP skills in Step 10 so clients can discover domain instructions directly from the server.
