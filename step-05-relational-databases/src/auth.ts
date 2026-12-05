import { cimd, validateClientIdUrl } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

export const MCP_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "notes:read",
  "notes:write",
  "org:admin",
] as const;

export interface AuthenticatedTenantContext {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches CIMD client metadata documents over HTTPS using the Workers Fetch API
 * without following redirects, validating that the client_id URL targets a
 * public HTTPS host before issuing any outbound request. Explicitly refuses
 * 301/302/303/307/308 redirects while allowing 304 Not Modified through for
 * Better Auth's conditional If-None-Match cache revalidation.
 */
export async function fetchCimdWithGuard(
  input: Parameters<ClientMetadataResourceFetch>[0],
  init: Parameters<ClientMetadataResourceFetch>[1],
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const validationError = validateClientIdUrl(url);
  if (validationError) {
    throw new TypeError(`Invalid CIMD metadata URL: ${validationError}`);
  }

  const response = await fetchImpl(input, {
    ...init,
    redirect: "manual",
  });

  if (response.redirected || REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error(`CIMD metadata fetch refused redirect (HTTP ${response.status}).`);
  }

  return response;
}

const cimdWorkersFetch: ClientMetadataResourceFetch = (input, init) =>
  fetchCimdWithGuard(input, init);

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return cleaned || "company";
}

/**
 * Queries the user's active (or first) organization membership from D1.
 */
export async function resolveMembershipForUser(
  db: D1Database,
  userId: string,
  preferredOrgId?: string,
): Promise<{ orgId: string; orgName: string; role: string; email: string } | null> {
  if (preferredOrgId) {
    const row = await db
      .prepare(
        `SELECT m.organizationId AS orgId, o.name AS orgName, m.role AS role, u.email AS email
         FROM member m
         JOIN organization o ON o.id = m.organizationId
         JOIN user u ON u.id = m.userId
         WHERE m.userId = ? AND m.organizationId = ?
         LIMIT 1`,
      )
      .bind(userId, preferredOrgId)
      .first<{ orgId: string; orgName: string; role: string; email: string }>();
    if (row) return row;
  }

  const fallback = await db
    .prepare(
      `SELECT m.organizationId AS orgId, o.name AS orgName, m.role AS role, u.email AS email
       FROM member m
       JOIN organization o ON o.id = m.organizationId
       JOIN user u ON u.id = m.userId
       WHERE m.userId = ?
       ORDER BY m.createdAt ASC
       LIMIT 1`,
    )
    .bind(userId)
    .first<{ orgId: string; orgName: string; role: string; email: string }>();

  return fallback ?? null;
}

/**
 * Builds the Better Auth configuration shared between the Worker runtime and
 * schema migration generation.
 */
export function buildAuthOptions(params: {
  database: BetterAuthOptions["database"];
  secret: string;
  baseUrl: string;
  onUserCreated?: (user: { id: string; name: string; email: string }) => Promise<void>;
  onSessionBeforeCreate?: (session: {
    userId: string;
    activeOrganizationId?: string | null;
  }) => Promise<string | null>;
}): BetterAuthOptions {
  const resourceUrl = `${params.baseUrl}/mcp`;

  return {
    baseURL: params.baseUrl,
    secret: params.secret,
    database: params.database,
    emailAndPassword: {
      enabled: true,
    },
    disabledPaths: ["/token"],
    trustedOrigins: [
      params.baseUrl,
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "https://claude.ai",
      "https://chatgpt.com",
    ],
    plugins: [
      jwt(),
      organization({
        allowUserToCreateOrganization: true,
      }),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: resourceUrl,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: [...MCP_SCOPES],
        customAccessTokenClaims: async ({ user }) => {
          if (!user?.id || !("prepare" in (params.database as object))) {
            return {};
          }
          const db = params.database as unknown as D1Database;
          const activeSession = await db
            .prepare(
              `SELECT activeOrganizationId FROM session WHERE userId = ? ORDER BY updatedAt DESC LIMIT 1`,
            )
            .bind(user.id)
            .first<{ activeOrganizationId: string | null }>();

          const membership = await resolveMembershipForUser(
            db,
            user.id,
            activeSession?.activeOrganizationId ?? undefined,
          );

          if (!membership) return {};
          return {
            orgId: membership.orgId,
            orgName: membership.orgName,
          };
        },
      }),
      cimd({
        fetchClientMetadataResource: cimdWorkersFetch,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            if (params.onUserCreated) {
              await params.onUserCreated({
                id: user.id,
                name: user.name,
                email: user.email,
              });
            }
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            if (!params.onSessionBeforeCreate) return;
            const activeOrgId = await params.onSessionBeforeCreate({
              userId: session.userId,
              activeOrganizationId:
                (session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null,
            });
            if (activeOrgId) {
              return {
                data: {
                  ...session,
                  activeOrganizationId: activeOrgId,
                },
              };
            }
          },
        },
      },
    },
  };
}

/**
 * Creates a request-scoped Better Auth instance backed by Cloudflare D1.
 */
export function createAuth(db: D1Database, secret: string, baseUrl: string) {
  let authInstance: ReturnType<typeof betterAuth>;

  const options = buildAuthOptions({
    database: db as unknown as BetterAuthOptions["database"],
    secret,
    baseUrl,
    onUserCreated: async (user) => {
      const label = user.name?.trim() || user.email.split("@")[0] || "Personal";
      const slug = `${sanitizeSlug(label)}-${user.id.slice(0, 6).toLowerCase()}`;
      await (
        authInstance.api as unknown as {
          createOrganization: (args: {
            body: { name: string; slug: string; userId: string };
          }) => Promise<unknown>;
        }
      ).createOrganization({
        body: {
          name: `${label}'s Company`,
          slug,
          userId: user.id,
        },
      });
    },
    onSessionBeforeCreate: async (session) => {
      if (session.activeOrganizationId) {
        return session.activeOrganizationId;
      }
      const membership = await resolveMembershipForUser(db, session.userId);
      return membership?.orgId ?? null;
    },
  });

  authInstance = betterAuth(options);
  return authInstance;
}
