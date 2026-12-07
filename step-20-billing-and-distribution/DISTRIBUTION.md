# Step 20 — Directory Distribution & Review Readiness (`DISTRIBUTION.md`)

## 1. Deployment Mode: Public Directory vs. Custom Connector

- **Private / Enterprise Client Deployments:** Delivered as a private **Custom Connector** behind Better Auth + OAuth 2.1, optionally paired with Stripe Billing (`LISTING_MODE=standard`) where `upgrade_plan` creates Stripe Checkout URL-mode elicitations.
- **ChatGPT Plugin Directory Mode (`LISTING_MODE=chatgpt_directory`):** Per OpenAI Plugin Guidelines Section 5.1 (*Commerce and Monetization*), public ChatGPT listings must not promote upgrades, pricing tiers, or checkout links in tool descriptions, tool outputs, or widgets. Setting `LISTING_MODE=chatgpt_directory` enforces the company's plan and `CompanyUsage` Durable Object quota while omitting `upgrade_plan` checkout links and upgrade UI cards.

## 2. Claude Connectors Directory Checklist

- [x] **OAuth 2.1 + PKCE + Dynamic Client Registration:** Verified via Better Auth endpoints (`/.well-known/oauth-protected-resource/mcp`, `401` on unauthenticated `POST /mcp`).
- [x] **Least-Privilege Scopes & Server-Side Auth:** Every tool calls `requireScopes(...)`, `requireTenantContext`, and Postgres Forced RLS (`forTenant`).
- [x] **Tool Annotations & Clear Descriptions:** `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` set accurately on all tools.
- [x] **Destructive & Costly Guardrails:** HMAC-sealed `requestState` (`confirmation.ts`) + elicitation + two-call fallback for `cancel_order`, `clear_draft`, `remove_member`, `add_policy_document`, and heavy quota-consuming actions (`generate_sales_report`, `start_sales_report`, `bulk_import_orders`).
- [x] **No Checkout Inside Chat or Widgets:** `PlanUsage` displays only current plan + usage bar; upgrades redirect via URL-mode elicitation (or plain Checkout link) to Stripe Checkout pages.
- [x] **Sandbox / Reviewer Test Account Plan:** Dedicated non-production reviewer account (`reviewer@stockroom.example`) seeded with isolated `org_reviewer_demo` sample data (`6` customers, `10` products, `24` orders) and Stripe **Test Mode** only (`sk_test_*`).
- [x] **Privacy Policy, Terms & Screenshots:** Drafts included below; live screenshots (`claude-limit.png`, `claude.png`, `chatgpt-limit.png`, `chatgpt.png`) committed in `step-20-billing-and-distribution/`.

## 3. OpenAI ChatGPT Plugin Directory Checklist

- [x] **Standard MCP App UI Compatibility:** Widgets use `@modelcontextprotocol/ext-apps` and dark/light CSS variables.
- [x] **Directory Monetization Compliance (`LISTING_MODE=chatgpt_directory`):** Hides pricing promotion, upgrade buttons, and Checkout links while keeping quota enforcement active.
- [x] **Untrusted Data Protection:** All SQL/company strings rendered via React text nodes (no `dangerouslySetInnerHTML`) + prompt-injection rules.

## 4. Draft Privacy Policy & Terms of Service

### Privacy Policy (Draft)
Stockroom MCP ("we", "our") processes only the order, catalog, company settings, policy document, and audit records needed to answer authenticated requests for your signed-in organization (`org_id`).
- **Isolation:** Data is isolated per organization using PostgreSQL Forced Row-Level Security (`app.tenant_id`), org-prefixed KV keys, and company-keyed Durable Objects (`org:<orgId>`).
- **Payments:** Subscription payments are processed solely by Stripe on Stripe-hosted Checkout pages. Stockroom never stores raw card numbers or CVV data.
- **Telemetry & Audit:** Structured operational spans/metrics exclude passwords, tokens, and PII. Audit logs are retained append-only per company.

### Terms of Service (Draft)
1. Use of the Stockroom MCP connector requires valid organizational authentication and is subject to your selected plan's monthly quota (`Free: 100 units/mo`, `Pro: 1,000 units/mo`, `Team: 10,000 units/mo`).
2. Stripe Checkout handles all subscription billing in test or production mode; plan upgrades and cancellations take effect exclusively upon verified Stripe webhook delivery.
3. Administrators are responsible for member invitations and role assignments within their company.

## 5. Remaining Manual Items Before Public Directory Submission

1. Host the final Privacy Policy, Terms of Service, and Support Contact pages on a verified production custom domain (e.g. `https://stockroom.example.com/privacy` and `/terms`).
2. Provision a persistent `reviewer@stockroom.example` test account in D1 + seeded Neon data (`Free` plan near quota + Stripe test card `4242...` instructions) for Anthropic/OpenAI directory reviewers.
3. Capture final promotional branding icons (`512x512` PNG) alongside `claude.png` and `chatgpt.png`.
