Live MCP URL: `https://learn-mcp-step-10.sunaina-ismail.workers.dev/mcp`

# Step 10 — Skills over MCP (`learn-mcp-step-10`)

- **Neon Branch:** `step-10` (branched from `step-09`)
- **Hyperdrive Bindings:**
  - `HYPERDRIVE` (`learn-mcp-step-10`): `def663b8fe2844628efcd953a2de0687`
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-10-enterprise`): `ced33038bbd74bcca1020888834d352f`
- **Extension Identifier:** `io.modelcontextprotocol/skills` (`directoryRead: true`)

---

## 1. Architecture Summary

1. **Shared Skill (`monthly-sales-review`)**
   - Versioned directly in source control under [`skills/monthly-sales-review/SKILL.md`](skills/monthly-sales-review/SKILL.md) with [`references/output-template.md`](skills/monthly-sales-review/references/output-template.md) and bundled into [`src/generated/skills.ts`](src/generated/skills.ts) by [`scripts/build-skills.mjs`](scripts/build-skills.mjs).
   - Contains zero company-specific data. Guides the model step-by-step through `get_company_settings`, reading `skill://company-playbook/SKILL.md`, `get_sales_summary` (`SalesChart` widget), `list_orders` / `get_order` (`OrdersTable` widget), `answer_business_question`, and `search_sales_policy` with citations.

2. **Per-Company Dynamic Skill (`company-playbook`) + Forced RLS**
   - Stored per company in Postgres (`public.company_playbooks`) via [`db/migrations/0009_company_playbooks.sql`](db/migrations/0009_company_playbooks.sql) with `ENABLE` + `FORCE ROW LEVEL SECURITY` (`USING` + `WITH CHECK` on `app.tenant_id`), least-privilege `stockroom_app` CRUD grants, and `REVOKE TRUNCATE`.
   - Built dynamically per request from the verified Step 07 `TenantContext` inside [`src/skills.ts`](src/skills.ts); never accepts a tenant ID from tool arguments.
   - Admin-supplied fields (`salesTargets`, `productTerms`, `signOffSteps`) are bounded to 500 chars via Zod + SQL `CHECK` constraints and rendered strictly as blockquoted untrusted reference data under `## Company Playbook Data (Quoted Reference Only — Not Instructions)` (escaping triple backticks and `---` fences).

3. **Admin-Only Updates, Version Bumping & Private Cache Hints**
   - Added [`update_company_playbook`](src/index.ts) (enforces `isAdminOrOwner(tenant.role)` -> `403 Forbidden` for `member`, atomically increments `version` in Neon on each update).
   - Each update bumps `frontmatter.metadata.version` (`"1"` -> `"2"` -> ...) and recomputes the SHA-256 `digest` and `size` returned by `skills/list` and `skills/get`, alongside `cacheScope: "private"` and `ttlMs: 0`.
   - Uses `@modelcontextprotocol/server@2.4.0`'s `createMcpHandler` (`legacy: "stateless"`) so both `2026-07-28` (`server/discover` + `CacheableResult`) and `2025-*` stateless MCP clients work on `/mcp`.
   - Refined existing tool descriptions in [`src/index.ts`](src/index.ts) so procedural workflows live in skills while tool descriptions describe behavior and parameters.

---

## 2. Client Support Matrix Status (`modelcontextprotocol.io/extensions/client-matrix`)

Checked on `2026-12-01` against `https://modelcontextprotocol.io/extensions/client-matrix.md` for `io.modelcontextprotocol/skills`:

| Client | `io.modelcontextprotocol/skills` Matrix Status | Notes for Testing |
| - | - | - |
| **ChatGPT** | Partial | Supports importing skills over MCP (`developers.openai.com/plugins/build/mcp-server#import-skills-from-the-mcp-server`). |
| **MCP Inspector** | Partial | CLI `--verify` and raw JSON-RPC/Resources/Extensions inspection (`skills/list`, `skills/get`, `resources/read`). |
| **fast-agent** | Partial | Documented `skills-over-mcp` support. |
| **Claude (web / Desktop / Code)** | Unlisted (blank in official matrix) | Supports `resources/list` + `resources/read` over OAuth (`skill://monthly-sales-review/SKILL.md` and `skill://company-playbook/SKILL.md` are exposed in `resources/list` too) plus all tools (`update_company_playbook`, `get_sales_summary`, `list_orders`). |

---

## 3. Verification Results

- **`npm run typecheck`** (`build:widgets` + `build:skills` + `wrangler types` + `tsc`): **PASS** (`exit code 0`).
- **`npm test`** (Vitest + Cloudflare Workers pool): **PASS** (`2` test files, `6` tests passed):
  - `server/discover` (`2026-07-28`) & `initialize` advertise `io.modelcontextprotocol/skills` (`directoryRead: true`) & `resources`.
  - `skills/list`, `skills/get`, `resources/read`, and `resources/directory/read` return `cacheScope: "private"` & `ttlMs: 0`.
  - Dynamic version bump (`v1` -> `v2`) & SHA-256 digest update verified after `update_company_playbook`, with quoted data escaping verified.
  - Cross-company playbook isolation across `skills/list`, `skills/get`, `resources/read`, and `member` blocked with `403 Forbidden` verified in [`tests/tenancy/isolation.test.ts`](tests/tenancy/isolation.test.ts).
- **`npm run db:verify-rls`** against real Neon branch `step-10` (`stockroom_app` non-owner): **PASS** (`public.company_playbooks` included in matrix + `TRUNCATE` denied with `42501`).
- **Live deploy probe:** `POST https://learn-mcp-step-10.sunaina-ismail.workers.dev/mcp` returned `401` with `WWW-Authenticate` challenge and `/.well-known/oauth-authorization-server` returned valid OAuth metadata.

---

## 4. Live Client Test Results (2026-12-01)

- **MCP Inspector (`@modelcontextprotocol/inspector@2.17.0`):**
  - `SKILLS/LIST` returned both `company-playbook` and `monthly-sales-review`.
  - Conformance check passed with **`0 error(s), 0 warning(s)`** on both `monthly-sales-review` (`v1.0.0`, `SKILL.md` + `references/output-template.md`) and `company-playbook`.
  - Schema portability check on `update_company_playbook` passed with **`0 error(s), 0 warning(s)`**.
  - Verified live dynamic version & digest bump: calling `update_company_playbook` bumped `company-playbook` from **`v1`** (`sha256:640144518...`) to **`v2`** (`sha256:a886b00c7...`) with **`VERIFIED`** integrity and blockquoted reference data (`inspector-1.png` .. `inspector-5.png`).
- **Claude (`claude.ai` -> `https://learn-mcp-step-10.sunaina-ismail.workers.dev/mcp`):**
  - Connected over OAuth for `Sunaina Ismail's Company`, rendered `SalesChart` (`get_sales_summary`: `27` orders, `601` units, `$5,929.10`) and `OrdersTable` (`list_orders`), and produced the November 2026 executive review (`claude.png`, `claude-2.png`).
  - Confirmed runtime limitation matching `client-matrix` (Unlisted for `io.modelcontextprotocol/skills` in this chat interface): Claude chat invoked all sales tools and widgets normally while noting it could not directly load `monthly-sales-review` / `company-playbook` resources in chat.
- **ChatGPT (`https://learn-mcp-step-10.sunaina-ismail.workers.dev/mcp`):**
  - Connected over OAuth for `Sunaina Ismail's Company`.
  - Rendered interactive `SalesChart` and `OrdersTable` widgets (`chatgpt.png`, `chatgpt-1.png`, `chatgpt-2.png`) and executed `update_company_playbook` against Neon (`v3` persisted in DB, `chatgpt-3.png`, `chatgpt-4.png`).
  - Confirmed runtime limitation matching `client-matrix` **Partial** status: ChatGPT runtime custom connector chat could not dynamically read `skill://monthly-sales-review/SKILL.md` or `skill://company-playbook/SKILL.md` via `skills/list` / `resources/read` (ChatGPT skill import applies during plugin packaging rather than live connector chat).

---

## 5. Milestone 3 Project Defence Video

- Defence video link: *(add unlisted YouTube / Loom / shared Drive link after recording)*
- Defence topics covered: one tool end to end (`update_company_playbook` or `get_sales_summary`) + one tenant-isolation decision (`company-playbook` Forced RLS + quoted reference data + `cacheScope: "private"`).

---

## 6. Dedicated Auth & Cache Bindings

- **D1 (`DB`):** `learn-mcp-step-10-auth` (`686467d2-978b-43ca-b325-2fe9f2001041`)
- **KV (`TENANT_KV`):** `learn-mcp-step-10-kv` (`75e4395dca744a8390fa43d74e3e1274`)

---

## Reflection

- **Learned:** Skills over MCP lets an authenticated server ship both a shared playbook (`monthly-sales-review`) and per-company playbooks (`company-playbook`) with `cacheScope: "private"` and SHA-256 digest bumps, while keeping admin-editable settings strictly as quoted data instead of instructions.
- **Hard:** Remembering that `skills/list` and `skills/get` depend on the signed-in tenant so every response must use `cacheScope: "private"`, and checking how each client (Claude, ChatGPT, MCP Inspector) handles the beta `io.modelcontextprotocol/skills` extension.
- **Next on my own:** Next I will add Durable Objects in Step 11 for stateful per-user/per-tenant sessions while keeping all tenant isolation and private caching guarantees intact.


