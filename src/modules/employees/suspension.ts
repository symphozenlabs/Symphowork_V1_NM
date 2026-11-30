import { and, desc, eq, lte } from "drizzle-orm";
import { db, type DbTransaction, withPlatformTransaction, withTenantTransaction } from "@/db/client";
import {
  employeeHistory,
  employees,
  employeeSuspensions,
  memberships,
  organizations,
  roles,
  users,
} from "@/db/schema";
import { recordAuditInTransaction } from "@/lib/audit";
import { AppError } from "@/lib/errors";
import { createDateInTimezone, localDateInTimezone } from "@/modules/attendance/calculator";
import { createNotification } from "@/modules/notifications/service";
import { authorize } from "@/modules/tenancy/authorization";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { isOrganizationOwnerEmployee } from "./service";
import { evaluateEmployeeAccountManagement, resolveEmployeeEffectiveRole } from "./visibility";

const ALLOWED_ACCESS_ADMIN_ROLES = new Set(["ORGANIZATION_OWNER", "ORG_ADMIN", "HR_ADMIN"]);

export type SuspendEmployeeInput = {
  reason: string;
  reactivationDate: string;
};

export type ManualReactivateEmployeeInput = {
  reason?: string;
};

export function validateFutureReactivationDate(
  reactivationDateStr: string,
  organizationTimezone: string,
  now = new Date()
): { scheduledReactivationDate: string; scheduledReactivationAt: Date; timezone: string } {
  const cleaned = typeof reactivationDateStr === "string" ? reactivationDateStr.trim() : "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(cleaned);
  if (!match) {
    throw new AppError("VALIDATION_ERROR", "A valid reactivation date (YYYY-MM-DD) is required.", 400);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new AppError("VALIDATION_ERROR", "The specified reactivation date is not a valid calendar date.", 400);
  }

  const tz = organizationTimezone || "UTC";
  const todayInOrgTz = localDateInTimezone(tz, now);
  if (cleaned <= todayInOrgTz) {
    throw new AppError(
      "VALIDATION_ERROR",
      `Reactivation date must be a future date after ${todayInOrgTz} (${tz}).`,
      400
    );
  }

  const scheduledReactivationAt = createDateInTimezone(cleaned, "00:00:00", tz);
  if (Number.isNaN(scheduledReactivationAt.getTime()) || scheduledReactivationAt <= now) {
    throw new AppError("VALIDATION_ERROR", "Reactivation date must be in the future.", 400);
  }

  return {
    scheduledReactivationDate: cleaned,
    scheduledReactivationAt,
    timezone: tz,
  };
}

export async function getActiveEmployeeSuspension(
  organizationId: string,
  employeeId: string,
  executor?: DbTransaction | typeof db
) {
  const client = executor ?? db;
  const [row] = await client
    .select()
    .from(employeeSuspensions)
    .where(
      and(
        eq(employeeSuspensions.organizationId, organizationId),
        eq(employeeSuspensions.employeeId, employeeId),
        eq(employeeSuspensions.status, "active")
      )
    )
    .orderBy(desc(employeeSuspensions.createdAt))
    .limit(1);
  return row ?? null;
}

export async function suspendEmployee(employeeId: string, input: SuspendEmployeeInput) {
  const actor = await resolveTenantContext();
  const actorRoleKey = actor.role?.key;
  if (
    !actor.organization ||
    actor.user.platformRole !== "NONE" ||
    actor.membership?.status !== "active" ||
    actor.membership.organizationId !== actor.organization.id ||
    !actorRoleKey ||
    !ALLOWED_ACCESS_ADMIN_ROLES.has(actorRoleKey)
  ) {
    throw new AppError(
      "FORBIDDEN",
      "Only an active Organization Owner or HR Admin can suspend employees.",
      403
    );
  }

  await authorize({
    organizationId: actor.organization.id,
    permission: "employee.suspend",
    context: actor,
  });

  const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
  if (!reason) {
    throw new AppError("VALIDATION_ERROR", "A suspension reason is required.", 400);
  }
  if (reason.length > 1000) {
    throw new AppError("VALIDATION_ERROR", "Suspension reason must be 1000 characters or fewer.", 400);
  }

  const organizationId = actor.organization.id;
  const now = new Date();

  return withTenantTransaction(organizationId, async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id, timezone: organizations.timezone })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    if (!org) throw new AppError("ORG_NOT_FOUND", "Organization was not found.", 404);

    const { scheduledReactivationDate, scheduledReactivationAt, timezone } = validateFutureReactivationDate(
      input?.reactivationDate ?? "",
      org.timezone,
      now
    );

    const [employee] = await tx
      .select()
      .from(employees)
      .where(and(eq(employees.organizationId, organizationId), eq(employees.id, employeeId)))
      .for("update");
    if (!employee) throw new AppError("NOT_FOUND", "Employee was not found in this organization.", 404);

    if (employee.userId === actor.user.id || (await isOrganizationOwnerEmployee(organizationId, employeeId, tx))) {
      throw new AppError("FORBIDDEN", "Organization Owner records cannot be suspended.", 403);
    }

    const targetEffective = await resolveEmployeeEffectiveRole(organizationId, employee, tx);
    const preCheck = evaluateEmployeeAccountManagement({
      actorUserId: actor.user.id,
      actorRoleKey,
      actorPlatformRole: actor.user.platformRole,
      actorMembershipStatus: actor.membership?.status,
      targetUserId: employee.userId,
      targetRoleKey: targetEffective.roleKey,
      targetPlatformRole: targetEffective.platformRole,
    });
    if (!preCheck.allowed) {
      throw new AppError("FORBIDDEN", preCheck.reason ?? "You are not authorized to suspend this employee.", 403);
    }

    if (employee.status === "exited" || employee.status === "terminated" || employee.status === "resigned") {
      throw new AppError("VALIDATION_ERROR", "An exited employee cannot be suspended.", 409);
    }

    const [offboardedEvent] = await tx
      .select({ id: employeeHistory.id })
      .from(employeeHistory)
      .where(
        and(
          eq(employeeHistory.organizationId, organizationId),
          eq(employeeHistory.employeeId, employeeId),
          eq(employeeHistory.eventType, "employee_offboarded")
        )
      )
      .limit(1);
    if (offboardedEvent) {
      throw new AppError("VALIDATION_ERROR", "An offboarded employee cannot be suspended.", 409);
    }

    if (!employee.userId) {
      throw new AppError(
        "VALIDATION_ERROR",
        "Only employees with an active workspace account can be suspended.",
        409
      );
    }

    const [targetMembership] = await tx
      .select({
        id: memberships.id,
        status: memberships.status,
        platformRole: users.platformRole,
        roleKey: roles.key,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .innerJoin(roles, eq(roles.id, memberships.roleId))
      .where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, employee.userId)))
      .for("update", { of: memberships });

    if (!targetMembership || targetMembership.platformRole !== "NONE" || targetMembership.roleKey === "ORGANIZATION_OWNER") {
      throw new AppError("FORBIDDEN", "The linked account cannot be suspended from this organization.", 403);
    }
    const lockedCheck = evaluateEmployeeAccountManagement({
      actorUserId: actor.user.id,
      actorRoleKey,
      actorPlatformRole: actor.user.platformRole,
      actorMembershipStatus: actor.membership?.status,
      targetUserId: employee.userId,
      targetRoleKey: targetMembership.roleKey,
      targetPlatformRole: targetMembership.platformRole,
    });
    if (!lockedCheck.allowed) {
      throw new AppError("FORBIDDEN", lockedCheck.reason ?? "You are not authorized to suspend this employee.", 403);
    }

    if (targetMembership.status === "removed") {
      throw new AppError("VALIDATION_ERROR", "Cannot suspend an account whose organization membership was removed.", 409);
    }
    if (targetMembership.status === "suspended") {
      throw new AppError("VALIDATION_ERROR", "This employee is already suspended.", 409);
    }
    if (targetMembership.status !== "active") {
      throw new AppError("VALIDATION_ERROR", "Only employees with an active membership can be suspended.", 409);
    }

    const existingActive = await getActiveEmployeeSuspension(organizationId, employeeId, tx);
    if (existingActive) {
      throw new AppError("VALIDATION_ERROR", "An active suspension already exists for this employee.", 409);
    }

    await tx
      .update(memberships)
      .set({ status: "suspended", updatedAt: now })
      .where(and(eq(memberships.id, targetMembership.id), eq(memberships.organizationId, organizationId)));

    const [suspension] = await tx
      .insert(employeeSuspensions)
      .values({
        organizationId,
        employeeId,
        userId: employee.userId,
        status: "active",
        reason,
        previousEmployeeStatus: employee.status,
        previousMembershipStatus: targetMembership.status,
        suspendedByUserId: actor.user.id,
        suspendedAt: now,
        scheduledReactivationDate,
        scheduledReactivationAt,
      })
      .returning();

    await tx.insert(employeeHistory).values({
      organizationId,
      employeeId,
      actorUserId: actor.user.id,
      eventType: "employee_suspended",
      reason,
      previousValue: JSON.stringify({
        status: employee.status,
        membershipStatus: targetMembership.status,
      }),
      newValue: JSON.stringify({
        status: employee.status,
        membershipStatus: "suspended",
        suspensionId: suspension.id,
        suspendedAt: now.toISOString(),
        scheduledReactivationDate,
        scheduledReactivationAt: scheduledReactivationAt.toISOString(),
        timezone,
        reason,
      }),
    });

    await recordAuditInTransaction(tx, {
      organizationId,
      actorUserId: actor.user.id,
      action: "employee_suspended",
      resource: "employee",
      resourceId: employeeId,
      metadata: {
        suspensionId: suspension.id,
        employeeId: employee.employeeId,
        employeeName: employee.displayName,
        reason,
        suspendedAt: now.toISOString(),
        scheduledReactivationDate,
        scheduledReactivationAt: scheduledReactivationAt.toISOString(),
        timezone,
      },
    });

    await createNotification(
      {
        organizationId,
        recipientUserId: employee.userId,
        category: "system",
        type: "employee.suspended",
        title: "Account access temporarily suspended",
        message: `Your workspace access has been placed in read-only mode until ${scheduledReactivationDate} (${timezone}). Reason: ${reason}`,
        entityType: "employee",
        entityId: employeeId,
        actionUrl: "/app/profile",
        idempotencyKey: `employee.suspended:${suspension.id}`,
      },
      tx
    );

    return { suspension };
  });
}

export async function manualReactivateEmployee(employeeId: string, input?: ManualReactivateEmployeeInput) {
  const actor = await resolveTenantContext();
  const actorRoleKey = actor.role?.key;
  if (
    !actor.organization ||
    actor.user.platformRole !== "NONE" ||
    actor.membership?.status !== "active" ||
    actor.membership.organizationId !== actor.organization.id ||
    !actorRoleKey ||
    !ALLOWED_ACCESS_ADMIN_ROLES.has(actorRoleKey)
  ) {
    throw new AppError(
      "FORBIDDEN",
      "Only an active Organization Owner or HR Admin can reactivate suspended employees.",
      403
    );
  }

  await authorize({
    organizationId: actor.organization.id,
    permission: "employee.reactivate",
    context: actor,
  });

  const reason = typeof input?.reason === "string" && input.reason.trim() ? input.reason.trim() : undefined;
  if (reason && reason.length > 1000) {
    throw new AppError("VALIDATION_ERROR", "Reactivation reason must be 1000 characters or fewer.", 400);
  }

  const organizationId = actor.organization.id;
  const now = new Date();

  return withTenantTransaction(organizationId, async (tx) => {
    const [employee] = await tx
      .select()
      .from(employees)
      .where(and(eq(employees.organizationId, organizationId), eq(employees.id, employeeId)))
      .for("update");
    if (!employee) throw new AppError("NOT_FOUND", "Employee was not found in this organization.", 404);

    if (employee.userId === actor.user.id || (await isOrganizationOwnerEmployee(organizationId, employeeId, tx))) {
      throw new AppError("FORBIDDEN", "Organization Owner records cannot be modified here.", 403);
    }

    const targetEffective = await resolveEmployeeEffectiveRole(organizationId, employee, tx);
    const preCheck = evaluateEmployeeAccountManagement({
      actorUserId: actor.user.id,
      actorRoleKey,
      actorPlatformRole: actor.user.platformRole,
      actorMembershipStatus: actor.membership?.status,
      targetUserId: employee.userId,
      targetRoleKey: targetEffective.roleKey,
      targetPlatformRole: targetEffective.platformRole,
    });
    if (!preCheck.allowed) {
      throw new AppError("FORBIDDEN", preCheck.reason ?? "You are not authorized to reactivate this employee.", 403);
    }

    if (employee.status === "exited") {
      throw new AppError("VALIDATION_ERROR", "Permanently offboarded employees cannot be reactivated.", 409);
    }

    const [activeSuspension] = await tx
      .select()
      .from(employeeSuspensions)
      .where(
        and(
          eq(employeeSuspensions.organizationId, organizationId),
          eq(employeeSuspensions.employeeId, employeeId),
          eq(employeeSuspensions.status, "active")
        )
      )
      .for("update");

    if (!activeSuspension) {
      throw new AppError("VALIDATION_ERROR", "This employee does not have an active suspension.", 409);
    }

    if (!employee.userId) {
      throw new AppError("VALIDATION_ERROR", "Employee does not have a linked account.", 409);
    }

    const [targetMembership] = await tx
      .select({
        id: memberships.id,
        status: memberships.status,
        platformRole: users.platformRole,
        roleKey: roles.key,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .innerJoin(roles, eq(roles.id, memberships.roleId))
      .where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, employee.userId)))
      .for("update", { of: memberships });

    if (!targetMembership || targetMembership.platformRole !== "NONE" || targetMembership.roleKey === "ORGANIZATION_OWNER") {
      throw new AppError("FORBIDDEN", "The linked account cannot be reactivated from this organization.", 403);
    }
    const lockedCheck = evaluateEmployeeAccountManagement({
      actorUserId: actor.user.id,
      actorRoleKey,
      actorPlatformRole: actor.user.platformRole,
      actorMembershipStatus: actor.membership?.status,
      targetUserId: employee.userId,
      targetRoleKey: targetMembership.roleKey,
      targetPlatformRole: targetMembership.platformRole,
    });
    if (!lockedCheck.allowed) {
      throw new AppError("FORBIDDEN", lockedCheck.reason ?? "You are not authorized to reactivate this employee.", 403);
    }

    if (targetMembership.status === "removed") {
      await tx
        .update(employeeSuspensions)
        .set({
          status: "offboarded",
          reactivationType: "offboarded",
          actualReactivatedAt: now,
          updatedAt: now,
        })
        .where(eq(employeeSuspensions.id, activeSuspension.id));
      throw new AppError("VALIDATION_ERROR", "Cannot reactivate an employee whose membership was removed.", 409);
    }

    const restoredMembershipStatus =
      activeSuspension.previousMembershipStatus === "active" ? "active" : "active";

    await tx
      .update(memberships)
      .set({ status: restoredMembershipStatus, updatedAt: now })
      .where(and(eq(memberships.id, targetMembership.id), eq(memberships.organizationId, organizationId)));

    const [updatedSuspension] = await tx
      .update(employeeSuspensions)
      .set({
        status: "reactivated",
        actualReactivatedAt: now,
        reactivatedByUserId: actor.user.id,
        reactivationType: "manual",
        reactivationReason: reason ?? null,
        updatedAt: now,
      })
      .where(eq(employeeSuspensions.id, activeSuspension.id))
      .returning();

    await tx.insert(employeeHistory).values({
      organizationId,
      employeeId,
      actorUserId: actor.user.id,
      eventType: "employee_manual_reactivated",
      reason: reason ?? "Manually reactivated by administrator",
      previousValue: JSON.stringify({
        status: employee.status,
        membershipStatus: targetMembership.status,
      }),
      newValue: JSON.stringify({
        status: employee.status,
        membershipStatus: restoredMembershipStatus,
        suspensionId: activeSuspension.id,
        suspendedAt: activeSuspension.suspendedAt.toISOString(),
        scheduledReactivationDate: activeSuspension.scheduledReactivationDate,
        scheduledReactivationAt: activeSuspension.scheduledReactivationAt.toISOString(),
        actualReactivatedAt: now.toISOString(),
        reactivationType: "manual",
        reason: reason ?? null,
      }),
    });

    await recordAuditInTransaction(tx, {
      organizationId,
      actorUserId: actor.user.id,
      action: "employee_manual_reactivated",
      resource: "employee",
      resourceId: employeeId,
      metadata: {
        suspensionId: activeSuspension.id,
        employeeId: employee.employeeId,
        employeeName: employee.displayName,
        reason: reason ?? null,
        suspendedAt: activeSuspension.suspendedAt.toISOString(),
        scheduledReactivationDate: activeSuspension.scheduledReactivationDate,
        scheduledReactivationAt: activeSuspension.scheduledReactivationAt.toISOString(),
        actualReactivatedAt: now.toISOString(),
        reactivationType: "manual",
      },
    });

    await createNotification(
      {
        organizationId,
        recipientUserId: employee.userId,
        category: "system",
        type: "employee.reactivated",
        title: "Workspace access restored",
        message: "Your workspace suspension has been lifted and full access has been restored.",
        entityType: "employee",
        entityId: employeeId,
        actionUrl: "/app",
        idempotencyKey: `employee.manual_reactivated:${activeSuspension.id}`,
      },
      tx
    );

    return { suspension: updatedSuspension };
  });
}

async function expireSingleSuspensionInTenant(
  organizationId: string,
  suspensionId: string,
  now: Date
): Promise<"reactivated" | "skipped"> {
  return withTenantTransaction(organizationId, async (tx) => {
    const [suspension] = await tx
      .select()
      .from(employeeSuspensions)
      .where(
        and(
          eq(employeeSuspensions.id, suspensionId),
          eq(employeeSuspensions.organizationId, organizationId)
        )
      )
      .for("update");

    if (!suspension || suspension.status !== "active" || suspension.scheduledReactivationAt > now) {
      return "skipped";
    }

    const [employee] = await tx
      .select()
      .from(employees)
      .where(and(eq(employees.organizationId, organizationId), eq(employees.id, suspension.employeeId)))
      .for("update");

    if (!employee || employee.status === "exited" || employee.status === "terminated" || employee.status === "resigned") {
      await tx
        .update(employeeSuspensions)
        .set({
          status: "offboarded",
          reactivationType: "offboarded",
          actualReactivatedAt: now,
          reactivationReason: "Employee offboarded prior to reactivation",
          updatedAt: now,
        })
        .where(eq(employeeSuspensions.id, suspension.id));
      return "skipped";
    }

    const [offboarded] = await tx
      .select({ id: employeeHistory.id })
      .from(employeeHistory)
      .where(
        and(
          eq(employeeHistory.organizationId, organizationId),
          eq(employeeHistory.employeeId, employee.id),
          eq(employeeHistory.eventType, "employee_offboarded")
        )
      )
      .limit(1);
    if (offboarded) {
      await tx
        .update(employeeSuspensions)
        .set({
          status: "offboarded",
          reactivationType: "offboarded",
          actualReactivatedAt: now,
          reactivationReason: "Employee offboarded prior to reactivation",
          updatedAt: now,
        })
        .where(eq(employeeSuspensions.id, suspension.id));
      return "skipped";
    }

    if (!employee.userId) {
      return "skipped";
    }

    const [target] = await tx
      .select({
        membershipId: memberships.id,
        membershipStatus: memberships.status,
        userStatus: users.status,
        platformRole: users.platformRole,
        roleKey: roles.key,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .innerJoin(roles, eq(roles.id, memberships.roleId))
      .where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, employee.userId)))
      .for("update", { of: memberships });

    if (!target) {
      return "skipped";
    }

    if (target.membershipStatus === "removed") {
      await tx
        .update(employeeSuspensions)
        .set({
          status: "offboarded",
          reactivationType: "offboarded",
          actualReactivatedAt: now,
          reactivationReason: "Membership removed prior to reactivation",
          updatedAt: now,
        })
        .where(eq(employeeSuspensions.id, suspension.id));
      return "skipped";
    }

    // Do not override independent security restrictions (disabled user, platform user, owner, or non-suspended membership).
    if (
      target.userStatus !== "active" ||
      target.platformRole !== "NONE" ||
      target.roleKey === "ORGANIZATION_OWNER" ||
      target.membershipStatus !== "suspended" ||
      suspension.previousMembershipStatus !== "active"
    ) {
      return "skipped";
    }

    await tx
      .update(memberships)
      .set({ status: "active", updatedAt: now })
      .where(
        and(
          eq(memberships.id, target.membershipId),
          eq(memberships.organizationId, organizationId),
          eq(memberships.status, "suspended")
        )
      );

    await tx
      .update(employeeSuspensions)
      .set({
        status: "reactivated",
        actualReactivatedAt: now,
        reactivatedByUserId: null,
        reactivationType: "automatic",
        reactivationReason: "Scheduled suspension period expired",
        updatedAt: now,
      })
      .where(eq(employeeSuspensions.id, suspension.id));

    await tx.insert(employeeHistory).values({
      organizationId,
      employeeId: employee.id,
      actorUserId: null,
      eventType: "employee_auto_reactivated",
      reason: "Scheduled suspension period expired",
      previousValue: JSON.stringify({
        status: employee.status,
        membershipStatus: "suspended",
      }),
      newValue: JSON.stringify({
        status: employee.status,
        membershipStatus: "active",
        suspensionId: suspension.id,
        suspendedAt: suspension.suspendedAt.toISOString(),
        scheduledReactivationDate: suspension.scheduledReactivationDate,
        scheduledReactivationAt: suspension.scheduledReactivationAt.toISOString(),
        actualReactivatedAt: now.toISOString(),
        reactivationType: "automatic",
      }),
    });

    await recordAuditInTransaction(tx, {
      organizationId,
      actorUserId: undefined,
      action: "employee_auto_reactivated",
      resource: "employee",
      resourceId: employee.id,
      metadata: {
        suspensionId: suspension.id,
        employeeId: employee.employeeId,
        employeeName: employee.displayName,
        suspendedAt: suspension.suspendedAt.toISOString(),
        scheduledReactivationDate: suspension.scheduledReactivationDate,
        scheduledReactivationAt: suspension.scheduledReactivationAt.toISOString(),
        actualReactivatedAt: now.toISOString(),
        reactivationType: "automatic",
      },
    });

    await createNotification(
      {
        organizationId,
        recipientUserId: employee.userId,
        category: "system",
        type: "employee.auto_reactivated",
        title: "Workspace access automatically restored",
        message: `Your scheduled suspension ended on ${suspension.scheduledReactivationDate}. Full workspace access has been restored.`,
        entityType: "employee",
        entityId: employee.id,
        actionUrl: "/app",
        idempotencyKey: `employee.auto_reactivated:${suspension.id}`,
      },
      tx
    );

    return "reactivated";
  });
}

export async function processExpiredSuspensions(options?: {
  organizationId?: string;
  userId?: string;
  employeeId?: string;
  now?: Date;
}): Promise<{ processedCount: number; reactivatedCount: number; skippedCount: number }> {
  const now = options?.now ?? new Date();

  const findCandidates = (tx: DbTransaction) =>
    tx
      .select({
        id: employeeSuspensions.id,
        organizationId: employeeSuspensions.organizationId,
      })
      .from(employeeSuspensions)
      .where(
        and(
          eq(employeeSuspensions.status, "active"),
          lte(employeeSuspensions.scheduledReactivationAt, now),
          options?.organizationId ? eq(employeeSuspensions.organizationId, options.organizationId) : undefined,
          options?.userId ? eq(employeeSuspensions.userId, options.userId) : undefined,
          options?.employeeId ? eq(employeeSuspensions.employeeId, options.employeeId) : undefined
        )
      );

  const candidates = options?.organizationId
    ? await withTenantTransaction(options.organizationId, findCandidates)
    : await withPlatformTransaction(findCandidates);

  let reactivatedCount = 0;
  let skippedCount = 0;

  for (const candidate of candidates) {
    const outcome = await expireSingleSuspensionInTenant(candidate.organizationId, candidate.id, now);
    if (outcome === "reactivated") reactivatedCount++;
    else skippedCount++;
  }

  return {
    processedCount: candidates.length,
    reactivatedCount,
    skippedCount,
  };
}
