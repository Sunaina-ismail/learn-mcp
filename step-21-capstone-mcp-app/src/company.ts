import * as z from "zod";
import { routeForTenant, type TenantRouterEnv } from "./router";
import type { TenantContext } from "./tenant";

export const CurrencySchema = z.enum(["USD", "PKR", "EUR", "GBP"]);

export interface CompanySettings {
  currency: z.infer<typeof CurrencySchema>;
  fiscalYearStartMonth: number;
  poApprovalThresholdUsd: number;
}

const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  poApprovalThresholdUsd: 500,
};

export function isManagerOrOwner(role: string): boolean {
  const norm = role.trim().toLowerCase();
  return norm === "owner" || norm === "admin" || norm === "manager";
}

export const isAdminOrOwner = isManagerOrOwner;

export async function getCompanySettings(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
): Promise<CompanySettings & { orgId: string; orgName: string }> {
  const fromDb = await routeForTenant(routerEnv, tenant, async (db) => {
    const res = await db.query<{
      currency: string;
      fiscal_year_start_month: number;
      po_approval_threshold_cents: number;
    }>(
      `
      SELECT currency, fiscal_year_start_month, po_approval_threshold_cents
      FROM public.company_settings
      WHERE org_id = $1
      LIMIT 1
      `,
      [tenant.orgId],
    );
    return res.rows[0] ?? null;
  });

  const parsedCurrency = CurrencySchema.safeParse(fromDb?.currency);
  const settings: CompanySettings = fromDb
    ? {
        currency: parsedCurrency.success ? parsedCurrency.data : "USD",
        fiscalYearStartMonth: Number(fromDb.fiscal_year_start_month),
        poApprovalThresholdUsd: Number(
          (Number(fromDb.po_approval_threshold_cents) / 100).toFixed(2),
        ),
      }
    : DEFAULT_SETTINGS;

  return {
    ...settings,
    orgId: tenant.orgId,
    orgName: tenant.orgName,
  };
}

export async function updateCompanySettings(
  routerEnv: TenantRouterEnv,
  tenant: TenantContext,
  input: {
    currency?: z.infer<typeof CurrencySchema>;
    fiscalYearStartMonth?: number;
    poApprovalThresholdUsd?: number;
  },
) {
  if (!isManagerOrOwner(tenant.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only managers, admins, or owners can update company settings. Your role in "${tenant.orgName}" is "${tenant.role}".`,
    };
  }

  if (
    input.currency === undefined &&
    input.fiscalYearStartMonth === undefined &&
    input.poApprovalThresholdUsd === undefined
  ) {
    return {
      ok: false as const,
      error: "Provide at least one setting to update (currency, fiscalYearStartMonth, or poApprovalThresholdUsd).",
    };
  }

  const updated = await routeForTenant(routerEnv, tenant, async (db) => {
    const currentRes = await db.query<{
      currency: string;
      fiscal_year_start_month: number;
      po_approval_threshold_cents: number;
    }>(
      `
      SELECT currency, fiscal_year_start_month, po_approval_threshold_cents
      FROM public.company_settings
      WHERE org_id = $1
      LIMIT 1
      `,
      [tenant.orgId],
    );
    const current = currentRes.rows[0];

    const currency =
      input.currency ??
      (CurrencySchema.safeParse(current?.currency).success
        ? (current!.currency as z.infer<typeof CurrencySchema>)
        : DEFAULT_SETTINGS.currency);
    const fiscalYearStartMonth =
      input.fiscalYearStartMonth ??
      (current
        ? Number(current.fiscal_year_start_month)
        : DEFAULT_SETTINGS.fiscalYearStartMonth);
    const thresholdCents =
      input.poApprovalThresholdUsd !== undefined
        ? Math.round(input.poApprovalThresholdUsd * 100)
        : current
          ? Number(current.po_approval_threshold_cents)
          : DEFAULT_SETTINGS.poApprovalThresholdUsd * 100;

    await db.query(
      `
      INSERT INTO public.company_settings (
        org_id, currency, fiscal_year_start_month, po_approval_threshold_cents, updated_at
      )
      VALUES ($1, $2, $3, $4, NOW())
      ON CONFLICT (org_id) DO UPDATE SET
        currency = EXCLUDED.currency,
        fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
        po_approval_threshold_cents = EXCLUDED.po_approval_threshold_cents,
        updated_at = NOW()
      `,
      [tenant.orgId, currency, fiscalYearStartMonth, thresholdCents],
    );

    return {
      currency,
      fiscalYearStartMonth,
      poApprovalThresholdUsd: Number((thresholdCents / 100).toFixed(2)),
    };
  });

  return {
    ok: true as const,
    orgId: tenant.orgId,
    orgName: tenant.orgName,
    settings: updated,
  };
}

export async function listMyCompanies(d1: D1Database, tenant: TenantContext) {
  const { results } = await d1
    .prepare(
      `
      SELECT o.id AS orgId, o.name AS orgName, o.slug AS slug, m.role AS role, m.createdAt AS joinedAt
      FROM member m
      JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY m.createdAt ASC
      `,
    )
    .bind(tenant.userId)
    .all<{
      orgId: string;
      orgName: string;
      slug: string;
      role: string;
      joinedAt: string;
    }>();

  return {
    currentOrgId: tenant.orgId,
    currentOrgName: tenant.orgName,
    currentRole: tenant.role,
    companies: (results ?? []).map((row) => ({
      ...row,
      isCurrentTokenCompany: row.orgId === tenant.orgId,
    })),
    reconnectNote:
      "Each OAuth token scopes to one company for its lifetime. Reconnect and pick another company on the Allow access screen to switch.",
  };
}

export async function inviteCompanyMember(
  d1: D1Database,
  tenant: TenantContext,
  input: { email: string; role: "member" | "admin" },
) {
  if (!isManagerOrOwner(tenant.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only managers, admins, or owners can invite members. Your role in "${tenant.orgName}" is "${tenant.role}".`,
    };
  }

  const email = input.email.trim().toLowerCase();
  const existingMember = await d1
    .prepare(
      `
      SELECT m.id AS memberId
      FROM member m
      JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND LOWER(u.email) = ?
      LIMIT 1
      `,
    )
    .bind(tenant.orgId, email)
    .first<{ memberId: string }>();

  if (existingMember) {
    return {
      ok: false as const,
      error: `${email} is already a member of "${tenant.orgName}".`,
    };
  }

  const invitationId = `inv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const now = new Date();
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  await d1
    .prepare(
      `
      INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
      VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)
      `,
    )
    .bind(
      invitationId,
      tenant.orgId,
      email,
      input.role,
      expires.toISOString(),
      now.toISOString(),
      tenant.userId,
    )
    .run();

  return {
    ok: true as const,
    invitation: {
      invitationId,
      companyId: tenant.orgId,
      companyName: tenant.orgName,
      email,
      role: input.role,
      status: "pending",
      expiresAt: expires.toISOString(),
    },
  };
}

export async function removeCompanyMember(
  d1: D1Database,
  tenant: TenantContext,
  input: { email: string },
) {
  if (!isManagerOrOwner(tenant.role)) {
    return {
      ok: false as const,
      error: `403 Forbidden: Only managers, admins, or owners can remove members. Your role in "${tenant.orgName}" is "${tenant.role}".`,
    };
  }

  const email = input.email.trim().toLowerCase();
  const target = await d1
    .prepare(
      `
      SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.email AS email
      FROM member m
      JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND LOWER(u.email) = ?
      LIMIT 1
      `,
    )
    .bind(tenant.orgId, email)
    .first<{ memberId: string; userId: string; role: string; email: string }>();

  if (!target) {
    return { ok: false as const, error: "Member not found in this company." };
  }
  if (target.userId === tenant.userId) {
    return { ok: false as const, error: "You cannot remove yourself from the company." };
  }
  if (target.role === "owner") {
    return { ok: false as const, error: "Company owner cannot be removed via remove_member." };
  }

  await d1
    .prepare(`DELETE FROM member WHERE id = ? AND organizationId = ?`)
    .bind(target.memberId, tenant.orgId)
    .run();

  await d1
    .prepare(
      `UPDATE session SET activeOrganizationId = NULL WHERE userId = ? AND activeOrganizationId = ?`,
    )
    .bind(target.userId, tenant.orgId)
    .run();

  return {
    ok: true as const,
    removed: {
      companyId: tenant.orgId,
      companyName: tenant.orgName,
      userId: target.userId,
      email: target.email,
      previousRole: target.role,
    },
  };
}
