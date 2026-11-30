import { error, isHttpError, isRedirect, redirect } from "@sveltejs/kit";
import { and, desc, eq } from "drizzle-orm";
import { can, isSuspendedContext } from "$lib/auth/policy";
import { tenantRead } from "$lib/server/tenant-read";
import { isOrganizationOwnerEmployee } from "$lib/server/employee-owner";
import { employeeHistory, employeeSuspensions } from "$lib/server/schema";
import { logger } from "$lib/logger";
import type { EmployeeDetails } from "$lib/domain/employees/types";
import { getEmployeeDetails } from "@/modules/employees/service";
import { processExpiredSuspensions } from "@/modules/employees/suspension";
import {
  canViewEmployeeDetail,
  evaluateEmployeeAccountManagement,
  normalizeDirectoryRoleKey,
} from "@/modules/employees/visibility";

function serializeSuspension(
  row: typeof employeeSuspensions.$inferSelect | undefined
): {
  id: string;
  reason: string;
  suspendedAt: string;
  scheduledReactivationDate: string;
  scheduledReactivationAt: string;
} | null {
  if (!row) return null;
  return {
    id: row.id,
    reason: row.reason,
    suspendedAt: row.suspendedAt.toISOString(),
    scheduledReactivationDate: row.scheduledReactivationDate,
    scheduledReactivationAt: row.scheduledReactivationAt.toISOString(),
  };
}

function getSafeDbErrorDiagnostics(cause: unknown): { code: string | null; message: string } {
  const err = cause as { code?: unknown; message?: unknown; cause?: { code?: unknown; message?: unknown } } | null;
  const code = typeof err?.code === "string" ? err.code : typeof err?.cause?.code === "string" ? err.cause.code : null;
  const rawMsg = typeof err?.message === "string" ? err.message : typeof err?.cause?.message === "string" ? err.cause.message : "Database query failed.";
  return {
    code,
    message: rawMsg.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-db-url]").slice(0, 300),
  };
}

export const load: import("./$types").PageServerLoad = async ({ locals, params }) => {
  const c = (await locals.context)!;
  if (!can(c, "employee.read")) redirect(303, "/app");

  const organizationId = c.organization!.id;
  const employeeId = params.employeeId;

  let loaded: {
    employee: Awaited<ReturnType<typeof getEmployeeDetails>>;
    owner: boolean;
    history: Array<typeof employeeHistory.$inferSelect>;
    suspensionRow: typeof employeeSuspensions.$inferSelect | undefined;
  };

  try {
    loaded = await tenantRead(c, async (tx) => {
      const [employee, owner, history, [suspensionRow]] = await Promise.all([
        getEmployeeDetails(organizationId, employeeId, tx as never),
        isOrganizationOwnerEmployee(organizationId, employeeId, tx),
        tx
          .select()
          .from(employeeHistory)
          .where(
            and(
              eq(employeeHistory.employeeId, employeeId),
              eq(employeeHistory.organizationId, organizationId)
            )
          )
          .orderBy(desc(employeeHistory.createdAt)),
        tx
          .select()
          .from(employeeSuspensions)
          .where(
            and(
              eq(employeeSuspensions.employeeId, employeeId),
              eq(employeeSuspensions.organizationId, organizationId),
              eq(employeeSuspensions.status, "active")
            )
          )
          .orderBy(desc(employeeSuspensions.createdAt))
          .limit(1),
      ]);
      return { employee, owner, history, suspensionRow };
    });
  } catch (cause) {
    if (isRedirect(cause) || isHttpError(cause)) throw cause;
    const diag = getSafeDbErrorDiagnostics(cause);
    logger.error("employee_profile_load_failed", {
      employeeId,
      organizationId,
      errorCode: diag.code,
      errorMessage: diag.message,
      migrationMissing: diag.code === "42P01",
    });
    throw cause;
  }

  if (!loaded.employee) {
    error(404, "Employee was not found.");
  }
  const normalizedViewerRole = normalizeDirectoryRoleKey(c.role?.key);
  if (loaded.employee.userId === c.user.id && normalizedViewerRole !== "ORGANIZATION_OWNER") {
    redirect(303, "/app/employees");
  }
  if (
    !canViewEmployeeDetail(
      {
        userId: c.user.id,
        roleKey: c.role?.key ?? null,
        platformRole: c.user.platformRole,
      },
      {
        id: loaded.employee.id,
        userId: loaded.employee.userId,
        roleKey: loaded.employee.roleKey ?? (loaded.owner ? "ORGANIZATION_OWNER" : null),
      }
    )
  ) {
    error(403, "You are not authorized to view this employee profile.");
  }

  let history = loaded.history;
  let activeSuspension = serializeSuspension(loaded.suspensionRow);

  // Only trigger targeted expiry reconciliation if an active suspension exists and is already due
  if (loaded.suspensionRow && loaded.suspensionRow.scheduledReactivationAt <= new Date()) {
    try {
      const result = await processExpiredSuspensions({
        organizationId,
        employeeId: loaded.employee.id,
      });
      if (result.reactivatedCount > 0) {
        const refreshed = await tenantRead(c, async (tx) => {
          const [nextHistory, [nextSuspension]] = await Promise.all([
            tx
              .select()
              .from(employeeHistory)
              .where(
                and(
                  eq(employeeHistory.employeeId, employeeId),
                  eq(employeeHistory.organizationId, organizationId)
                )
              )
              .orderBy(desc(employeeHistory.createdAt)),
            tx
              .select()
              .from(employeeSuspensions)
              .where(
                and(
                  eq(employeeSuspensions.employeeId, employeeId),
                  eq(employeeSuspensions.organizationId, organizationId),
                  eq(employeeSuspensions.status, "active")
                )
              )
              .orderBy(desc(employeeSuspensions.createdAt))
              .limit(1),
          ]);
          return { nextHistory, nextSuspension };
        });
        history = refreshed.nextHistory;
        activeSuspension = serializeSuspension(refreshed.nextSuspension);
      }
    } catch (cause) {
      const diag = getSafeDbErrorDiagnostics(cause);
      logger.error("employee_profile_expiry_reconcile_failed", {
        employeeId: loaded.employee.id,
        organizationId,
        errorCode: diag.code,
        errorMessage: diag.message,
      });
    }
  }

  const isOwnerViewer = normalizedViewerRole === "ORGANIZATION_OWNER" || c.user.platformRole !== "NONE";
  const isViewerActive = !isSuspendedContext(c);
  const editable = isViewerActive && (!loaded.owner || isOwnerViewer);
  const accessCheck = evaluateEmployeeAccountManagement({
    actorUserId: c.user.id,
    actorRoleKey: c.role?.key ?? null,
    actorPlatformRole: c.user.platformRole,
    actorMembershipStatus: c.membership?.status ?? null,
    targetUserId: loaded.employee.userId,
    targetRoleKey: loaded.employee.roleKey ?? (loaded.owner ? "ORGANIZATION_OWNER" : null),
  });
  const canManageAccess =
    isViewerActive &&
    accessCheck.allowed &&
    !loaded.owner &&
    loaded.employee.status !== "exited" &&
    !history.some((event) => event.eventType === "employee_offboarded");

  const serializedEmployee = JSON.parse(JSON.stringify(loaded.employee)) as EmployeeDetails;

  return {
    employee: serializedEmployee,
    history,
    activeSuspension,
    isOwnerRecord: loaded.owner,
    user: c.user,
    isOwnerViewer,
    canManageAccess,
    organizationTimezone: c.organization!.timezone,
    canInvite: editable && can(c, "employee.invite"),
    canOnboard: editable && can(c, "employee.onboard"),
    canUpdate: editable && can(c, "employee.update"),
    canReadAttendance: can(c, "attendance.read"),
    tenant: { role: c.role },
  };
};
