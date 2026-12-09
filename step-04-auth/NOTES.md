Live MCP URL: `https://learn-mcp-step-04.sunaina-ismail.workers.dev/mcp`

# Step 04: Adding Authorization with Better Auth and D1 — Notes

## What was built

Added OAuth 2.1 authorization and company/user tenant scoping to Stockroom's MCP server (`learn-mcp-step-04`) using Better Auth (`1.7.28`), `@better-auth/mcp`, `@better-auth/cimd`, and Cloudflare D1 (`learn-mcp-auth`):

- **D1 auth database (`migrations/0001_init.sql`):** Stores Better Auth users, sessions, JWKS keys, organizations, members, OAuth clients, consents, and tokens in Cloudflare D1 (`DB` binding).
- **OAuth + MCP protection (`src/auth.ts`, `src/index.ts`):**
  - Exposes RFC 9728 Protected Resource Metadata (`/.well-known/oauth-protected-resource/mcp`) and RFC 8414 / OIDC Discovery (`/.well-known/oauth-authorization-server/api/auth` and root `/.well-known/oauth-authorization-server`).
  - Protects `/mcp` with `requireMcpAuth` (verifying JWT signature, `iss`, `aud` = `/mcp` resource URL, `exp`, and `azp`), returning `401` with `WWW-Authenticate` (`resource_metadata`) when unauthenticated.
  - Serves HTML sign-in (`/login`) and consent (`/consent`) pages (`src/pages.ts`).
- **Companies & roles (`organization` plugin):**
  - On first sign-up, `databaseHooks.user.create.after` automatically creates a personal company (`<Name>'s Company`) with the user as `owner`.
  - On every `/mcp` request, `resolveMembershipForUser` re-checks the caller's current membership and role in D1's `member` table (never trusting stale token roles or any tool input).
- **Per-user KV notes & RBAC:**
  - All KV keys are prefixed with `org:<orgId>:user:<userId>:note:<noteId>` using the verified identity from `ctx.http.authInfo.extra`.
  - Added admin-only `list_company_members` tool: allows `owner`/`admin` and returns a `403 Forbidden` recoverable error for `member` users.

## Client registration: CIMD vs. DCR

- **Client ID Metadata Documents (`@better-auth/cimd` with `metadataProfile: "mcp-2026-07-28"`):** Preferred in the 2026-07-28 MCP spec. Clients identify themselves with an HTTPS URL (`client_id`) pointing to their metadata JSON, avoiding unauthenticated client-record sprawl in D1. Advertised via `client_id_metadata_document_supported: true`.
- **Dynamic Client Registration (`allowDynamicClientRegistration: true`, `allowUnauthenticatedClientRegistration: true`):** Kept enabled as the spec-allowed fallback for clients (such as Claude / ChatGPT connectors or test harnesses) that still call `/api/auth/oauth2/register`.

## Security review

- **Token audience & issuer:** Access tokens are minted for `${origin}/mcp` (`resource`) and verified via `requireMcpAuth` (`iss`, `aud`, `exp`, `azp`).
- **Membership re-validation:** Even if a user holds an unexpired JWT, removing them from the organization in D1 causes the very next `/mcp` request to fail with `403`.
- **Secrets:** `BETTER_AUTH_SECRET` is stored in `.dev.vars` locally (gitignored) and via `wrangler secret put BETTER_AUTH_SECRET` in production; `.dev.vars.example` contains placeholders only.
- **CIMD redirect & cache guard (`fetchCimdWithGuard`):** Refuses `301/302/303/307/308` redirects explicitly while allowing `304 Not Modified` through for conditional `If-None-Match` cache revalidation (tested in `test/index.test.ts`).
- **CORS & XSS:** `/mcp` responses (including `401` / `403` challenges) include CORS headers exposing `WWW-Authenticate`, and `/login` / `/consent` populate dynamic fields via `.textContent`.

## How to run, test, and deploy

```bash
npm install
npx wrangler d1 migrations apply learn-mcp-auth --local
npm run typecheck
npm test
npx wrangler d1 migrations apply learn-mcp-auth --remote
npx wrangler secret put BETTER_AUTH_SECRET
npm run deploy
```

## Milestone 1 Project Defence

- Defence video link: *(add unlisted YouTube / Loom / shared Drive link after recording)*
- Defence topics covered:
  1. Live demo in Claude or ChatGPT (`https://learn-mcp-step-04.sunaina-ismail.workers.dev/mcp`).
  2. One tool end-to-end (`create_note` or `list_company_members`: Zod schema -> `requireMcpAuth` JWT verification -> D1 membership check -> KV/D1 -> `structuredContent`).
  3. Tenant-isolation decision (`orgId` and `userId` come solely from verified token + D1 `member` lookup, scoping KV keys as `org:<orgId>:user:<userId>:note:<noteId>`, proven by `test/index.test.ts`).
  4. One engineering adjustment made during build (e.g., adding CORS headers to `401`/`403` challenges and root `/.well-known/oauth-authorization-server` alias alongside RFC 8414 `/api/auth` metadata).

## Reflection

- **Learned:** Authorization and tenant scoping belong in server-side middleware (`requireMcpAuth` + live D1 `member` re-verification), scoping every KV key with `org:<orgId>:user:<userId>` rather than trusting client-supplied IDs or static token claims.
- **Hard:** Supporting both CIMD (`metadataProfile: "mcp-2026-07-28"`) and DCR while handling root `/.well-known/oauth-authorization-server` aliases and CORS headers on `401`/`403` challenges so Claude and ChatGPT could connect smoothly.
- **Next on my own:** Connect Stockroom's MCP server to real Neon relational PostgreSQL schemas (`1NF`–`3NF`), Hyperdrive connection pooling, and Forced Row-Level Security across steps 5 and 6.
