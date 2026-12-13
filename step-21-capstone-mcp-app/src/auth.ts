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
  "inventory:read",
  "inventory:write",
  "org:admin",
] as const;

export interface AuthenticatedTenantContext {
  userId: string;
  orgId: string;
  orgName: string;
  role: string;
  email: string;
}

/**
 * Issues a single non-redirecting CIMD metadata fetch and rejects HTTP 3xx
 * redirects (other than 304 Not Modified) to prevent SSRF redirect bypasses.
 */
export async function fetchCimdWithGuard(
  fetchImpl: typeof fetch,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetchImpl(input, {
    ...init,
    redirect: "manual",
  });

  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    throw new TypeError(`CIMD metadata fetch refused HTTP redirect (${response.status}).`);
  }

  return response;
}

/**
 * Fetches CIMD client metadata documents over HTTPS using the Workers Fetch API
 * without following redirects, validating that the client_id URL targets a
 * public HTTPS host before issuing any outbound request.
 */
const cimdWorkersFetch: ClientMetadataResourceFetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const validationError = validateClientIdUrl(url);
  if (validationError) {
    throw new TypeError(`Invalid CIMD metadata URL: ${validationError}`);
  }

  return fetchCimdWithGuard(fetch, input, init);
};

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
export function createAuth(
  db: D1Database,
  secret: string,
  baseUrl: string,
  onOrgCreated?: (orgId: string, orgName: string) => Promise<void>,
) {
  let authInstance: ReturnType<typeof betterAuth>;

  const options = buildAuthOptions({
    database: db as unknown as BetterAuthOptions["database"],
    secret,
    baseUrl,
    onUserCreated: async (user) => {
      const label = user.name?.trim() || user.email.split("@")[0] || "Personal";
      const slug = `${sanitizeSlug(label)}-${user.id.slice(0, 6).toLowerCase()}`;
      const orgName = `${label}'s Company`;
      const created = (await (
        authInstance.api as unknown as {
          createOrganization: (args: {
            body: { name: string; slug: string; userId: string };
          }) => Promise<{ id?: string } | null>;
        }
      ).createOrganization({
        body: {
          name: orgName,
          slug,
          userId: user.id,
        },
      })) as { id?: string } | null;

      if (created?.id && onOrgCreated) {
        await onOrgCreated(created.id, orgName).catch(() => {});
      }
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
