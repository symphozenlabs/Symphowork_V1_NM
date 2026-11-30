import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { withTenantTransaction } from "@/db/client";
import { employeeHistory, employees, employeeSuspensions, users } from "@/db/schema";
import { AppError } from "@/lib/errors";
import { authorize } from "@/modules/tenancy/authorization";
import { resolveTenantContext } from "@/modules/tenancy/context";

export const LIFECYCLE_AUDIT_EVENT_TYPES = [
  "joining",
  "onboarding_completed",
  "admin_provisioned",
  "employee_suspended",
  "employee_auto_reactivated",
  "employee_manual_reactivated",
  "employee_offboarded",
] as const;

export type LifecycleAuditEventType = (typeof LIFECYCLE_AUDIT_EVENT_TYPES)[number];

export type OwnerLifecycleAuditFilters = {
  employeeId?: string;
  action?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
};

function safeJsonParse(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function isOrganizationOwnerContext(context: {
  user: { platformRole: string };
  membership: { status: string; organizationId: string } | null;
  organization: { id: string } | null;
  role: { key: string } | null;
} | null): boolean {
  if (!context || !context.organization || !context.membership) return false;
  if (context.user.platformRole !== "NONE") return false;
  if (context.membership.status !== "active") return false;
  if (context.membership.organizationId !== context.organization.id) return false;
  return context.role?.key === "ORGANIZATION_OWNER" || context.role?.key === "ORG_ADMIN";
}

export async function listOwnerEmployeeLifecycleAudit(filters: OwnerLifecycleAuditFilters = {}) {
  const actor = await resolveTenantContext();
  if (!isOrganizationOwnerContext(actor)) {
    throw new AppError(
      "FORBIDDEN",
      "Only the active Organization Owner can view employee lifecycle audit history.",
      403
    );
  }

  const organizationId = actor.organization!.id;
  await authorize({
    organizationId,
    permission: "employee.audit.view",
    context: actor,
  });

  const page = Math.max(1, Number(filters.page ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(filters.pageSize ?? 50) || 50));

  const actionFilter =
    filters.action && (LIFECYCLE_AUDIT_EVENT_TYPES as readonly string[]).includes(filters.action)
      ? [filters.action]
      : [...LIFECYCLE_AUDIT_EVENT_TYPES];

  const fromDate = filters.from && /^\d{4}-\d{2}-\d{2}$/.test(filters.from) ? new Date(`${filters.from}T00:00:00.000Z`) : null;
  const toDate = filters.to && /^\d{4}-\d{2}-\d{2}$/.test(filters.to) ? new Date(`${filters.to}T23:59:59.999Z`) : null;

  return withTenantTransaction(organizationId, async (tx) => {
    const conditions = [
      eq(employeeHistory.organizationId, organizationId),
      inArray(employeeHistory.eventType, actionFilter),
      filters.employeeId ? eq(employeeHistory.employeeId, filters.employeeId) : undefined,
      fromDate ? gte(employeeHistory.createdAt, fromDate) : undefined,
      toDate ? lte(employeeHistory.createdAt, toDate) : undefined,
    ].filter(Boolean);

    const rows = await tx
      .select({
        history: employeeHistory,
        employeeDisplayName: employees.displayName,
        employeeCode: employees.employeeId,
        employeeStatus: employees.status,
        actorFullName: users.fullName,
        actorEmail: users.email,
      })
      .from(employeeHistory)
      .innerJoin(employees, eq(employees.id, employeeHistory.employeeId))
      .leftJoin(users, eq(users.id, employeeHistory.actorUserId))
      .where(and(...conditions))
      .orderBy(desc(employeeHistory.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    const employeeIds = Array.from(new Set(rows.map((r) => r.history.employeeId)));
    const suspensionRows = employeeIds.length
      ? await tx
          .select()
          .from(employeeSuspensions)
          .where(
            and(
              eq(employeeSuspensions.organizationId, organizationId),
              inArray(employeeSuspensions.employeeId, employeeIds)
            )
          )
      : [];

    const suspensionById = new Map(suspensionRows.map((s) => [s.id, s]));

    const orgEmployees = await tx
      .select({
        id: employees.id,
        displayName: employees.displayName,
        employeeId: employees.employeeId,
        status: employees.status,
      })
      .from(employees)
      .where(eq(employees.organizationId, organizationId));

    const events = rows.map((row) => {
      const prev = safeJsonParse(row.history.previousValue);
      const next = safeJsonParse(row.history.newValue);
      const suspensionId = asString(next?.suspensionId);
      const linkedSuspension = suspensionId ? suspensionById.get(suspensionId) ?? null : null;

      const isAutoReactivation = row.history.eventType === "employee_auto_reactivated";
      const actorAvailable = Boolean(row.history.actorUserId && row.actorFullName);

      const previousStatus =
        asString(prev?.status) ??
        (typeof row.history.previousValue === "string" && !prev ? row.history.previousValue : null);
      const newStatus =
        asString(next?.status) ??
        (typeof row.history.newValue === "string" && !next ? row.history.newValue : null);

      return {
        id: row.history.id,
        employeeUuid: row.history.employeeId,
        employeeId: row.employeeCode,
        employeeName: row.employeeDisplayName,
        currentEmployeeStatus: row.employeeStatus,
        action: row.history.eventType,
        actorId: isAutoReactivation ? "SYSTEM" : row.history.actorUserId ?? null,
        actorName: isAutoReactivation
          ? "System (Automatic Reactivation)"
          : actorAvailable
            ? row.actorFullName
            : null,
        actorEmail: actorAvailable ? row.actorEmail : null,
        actorUnavailable: !isAutoReactivation && !actorAvailable,
        reason: row.history.reason ?? asString(next?.reason) ?? null,
        previousStatus,
        newStatus,
        previousMembershipStatus: asString(prev?.membershipStatus),
        newMembershipStatus: asString(next?.membershipStatus),
        suspensionStartDate:
          linkedSuspension?.suspendedAt?.toISOString() ?? asString(next?.suspendedAt) ?? null,
        scheduledReactivationDate:
          linkedSuspension?.scheduledReactivationDate ?? asString(next?.scheduledReactivationDate) ?? null,
        scheduledReactivationAt:
          linkedSuspension?.scheduledReactivationAt?.toISOString() ??
          asString(next?.scheduledReactivationAt) ??
          null,
        actualReactivatedAt:
          linkedSuspension?.actualReactivatedAt?.toISOString() ??
          asString(next?.actualReactivatedAt) ??
          null,
        offboardedAt:
          row.history.eventType === "employee_offboarded"
            ? asString(next?.offboardedAt) ?? row.history.createdAt.toISOString()
            : null,
        eventTimestamp: row.history.createdAt.toISOString(),
      };
    });

    return {
      events,
      employees: orgEmployees,
      page,
      pageSize,
    };
  });
}
