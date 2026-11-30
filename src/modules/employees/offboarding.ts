import { and, eq, ne } from "drizzle-orm";
import { withTenantTransaction } from "@/db/client";
import {
  employeeHistory,
  employees,
  employeeSuspensions,
  invitations,
  memberships,
  roles,
  sessions,
  users,
} from "@/db/schema";
import { recordAuditInTransaction } from "@/lib/audit";
import { AppError } from "@/lib/errors";
import { authorize } from "@/modules/tenancy/authorization";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { isOrganizationOwnerEmployee } from "./service";
import { evaluateEmployeeAccountManagement, resolveEmployeeEffectiveRole } from "./visibility";

const ALLOWED_OFFBOARD_ROLES = new Set(["ORGANIZATION_OWNER", "ORG_ADMIN", "HR_ADMIN"]);

export type OffboardEmployeeInput = {
  reason: string;
};

export async function offboardEmployee(employeeId: string, input?: OffboardEmployeeInput) {
  const actor = await resolveTenantContext();
  const actorRoleKey = actor.role?.key;
  if (
    !actor.organization ||
    actor.user.platformRole !== "NONE" ||
    actor.membership?.status !== "active" ||
    actor.membership.organizationId !== actor.organization.id ||
    !actorRoleKey ||
    !ALLOWED_OFFBOARD_ROLES.has(actorRoleKey)
  ) {
    throw new AppError(
      "FORBIDDEN",
      "Only an active Organization Owner or HR Admin can offboard employees.",
      403
    );
  }

  await authorize({
    organizationId: actor.organization.id,
    permission: "employee.offboard",
    context: actor,
  });

  const reason = typeof input?.reason === "string" ? input.reason.trim() : "";
  if (!reason) {
    throw new AppError("VALIDATION_ERROR", "A reason for offboarding is required.", 400);
  }
  if (reason.length > 500) {
    throw new AppError("VALIDATION_ERROR", "Offboarding reason must be 500 characters or fewer.", 400);
  }

  const organizationId = actor.organization.id;
  return withTenantTransaction(organizationId, async (tx) => {
    const [employee] = await tx
      .select()
      .from(employees)
      .where(and(eq(employees.organizationId, organizationId), eq(employees.id, employeeId)))
      .for("update");
    if (!employee) throw new AppError("NOT_FOUND", "Employee was not found in this organization.", 404);
    if (employee.userId === actor.user.id || (await isOrganizationOwnerEmployee(organizationId, employeeId, tx))) {
      throw new AppError("FORBIDDEN", "Organization Owner records cannot be offboarded.", 403);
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
      throw new AppError("FORBIDDEN", preCheck.reason ?? "You are not authorized to offboard this employee.", 403);
    }

    const audited = await tx.query.employeeHistory.findFirst({
      where: and(
        eq(employeeHistory.organizationId, organizationId),
        eq(employeeHistory.employeeId, employeeId),
        eq(employeeHistory.eventType, "employee_offboarded")
      ),
    });

    const now = new Date();
    let revokedSessions = 0;
    let previousMembershipStatus: string | null = null;
    if (employee.userId) {
      // A membership is unique per user. Only revoke sessions for the verified linked
      // tenant member, never for a platform user or a user outside this tenant.
      const [target] = await tx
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
      if (!target || target.platformRole !== "NONE" || target.roleKey === "ORGANIZATION_OWNER") {
        throw new AppError("FORBIDDEN", "The linked account cannot be offboarded from this organization.", 403);
      }
      const lockedCheck = evaluateEmployeeAccountManagement({
        actorUserId: actor.user.id,
        actorRoleKey,
        actorPlatformRole: actor.user.platformRole,
        actorMembershipStatus: actor.membership?.status,
        targetUserId: employee.userId,
        targetRoleKey: target.roleKey,
        targetPlatformRole: target.platformRole,
      });
      if (!lockedCheck.allowed) {
        throw new AppError("FORBIDDEN", lockedCheck.reason ?? "You are not authorized to offboard this employee.", 403);
      }
      previousMembershipStatus = target.status;
      await tx
        .update(memberships)
        .set({ status: "removed", updatedAt: now })
        .where(
          and(
            eq(memberships.id, target.id),
            eq(memberships.organizationId, organizationId),
            ne(memberships.status, "removed")
          )
        );
      revokedSessions = (
        await tx.delete(sessions).where(eq(sessions.userId, employee.userId)).returning({ id: sessions.id })
      ).length;
    }

    const revoked = await tx
      .update(invitations)
      .set({ status: "revoked", updatedAt: now })
      .where(
        and(
          eq(invitations.organizationId, organizationId),
          eq(invitations.employeeId, employeeId),
          eq(invitations.status, "pending")
        )
      )
      .returning({ id: invitations.id });

    // Close out any active suspension so automatic reactivation can never restore an offboarded employee.
    await tx
      .update(employeeSuspensions)
      .set({
        status: "offboarded",
        reactivationType: "offboarded",
        actualReactivatedAt: now,
        reactivatedByUserId: actor.user.id,
        reactivationReason: reason,
        updatedAt: now,
      })
      .where(
        and(
          eq(employeeSuspensions.organizationId, organizationId),
          eq(employeeSuspensions.employeeId, employeeId),
          eq(employeeSuspensions.status, "active")
        )
      );

    if (employee.status !== "exited") {
      await tx
        .update(employees)
        .set({ status: "exited", updatedAt: now })
        .where(and(eq(employees.organizationId, organizationId), eq(employees.id, employeeId)));
    }

    if (!audited) {
      await tx.insert(employeeHistory).values({
        organizationId,
        employeeId,
        actorUserId: actor.user.id,
        eventType: "employee_offboarded",
        reason,
        previousValue: JSON.stringify({
          status: employee.status,
          membershipStatus: previousMembershipStatus,
        }),
        newValue: JSON.stringify({
          status: "exited",
          membershipStatus: employee.userId ? "removed" : null,
          offboardedAt: now.toISOString(),
          reason,
        }),
      });
      await recordAuditInTransaction(tx, {
        organizationId,
        actorUserId: actor.user.id,
        action: "employee_offboarded",
        resource: "employee",
        resourceId: employeeId,
        metadata: {
          employeeId: employee.employeeId,
          employeeName: employee.displayName,
          reason,
          offboardedAt: now.toISOString(),
          revokedSessions,
          revokedInvitations: revoked.length,
        },
      });
    }

    return {
      alreadyOffboarded: Boolean(audited),
      revokedSessions,
      revokedInvitations: revoked.length,
      offboardedAt: now.toISOString(),
    };
  });
}
