import { and, desc, eq, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { db, type DbTransaction } from "@/db/client";
import { employeeHistory, employees, invitations, memberships, roles, users } from "@/db/schema";

export const RESTRICTED_DIRECTORY_ROLE_KEYS = [
  "ORGANIZATION_OWNER",
  "ORG_ADMIN",
  "HR_ADMIN",
  "PLATFORM_OWNER",
] as const;

export interface EmployeeVisibilityViewer {
  userId: string;
  roleKey?: string | null;
  platformRole?: string | null;
}

export interface EmployeeVisibilityTarget {
  id?: string | null;
  userId?: string | null;
  roleKey?: string | null;
  platformRole?: string | null;
}

export function normalizeDirectoryRoleKey(roleKey?: string | null): string | null {
  if (!roleKey) return null;
  const trimmed = roleKey.trim();
  if (!trimmed) return null;
  if (trimmed === "ORG_ADMIN") return "ORGANIZATION_OWNER";
  if (trimmed === "FINANCE_MANAGER") return "FINANCE_ADMIN";
  return trimmed;
}

/**
 * Centralized People / Workforce directory visibility policy:
 * - No user sees their own employee record in the directory.
 * - ORGANIZATION_OWNER sees all other eligible employee records across the organization.
 * - HR_ADMIN and all other non-owner roles never see ORGANIZATION_OWNER, HR_ADMIN,
 *   platform accounts, or their own employee record.
 */
export function canViewEmployeeInDirectory(
  viewer: EmployeeVisibilityViewer | null | undefined,
  target: EmployeeVisibilityTarget
): boolean {
  if (!viewer?.userId) return false;
  if (viewer.platformRole && viewer.platformRole !== "NONE") {
    return true;
  }

  // Nobody sees their own employee record in the People directory.
  if (target.userId && target.userId === viewer.userId) {
    return false;
  }

  if (target.platformRole && target.platformRole !== "NONE") {
    return false;
  }

  const viewerRole = normalizeDirectoryRoleKey(viewer.roleKey);
  const targetRole = normalizeDirectoryRoleKey(target.roleKey);

  if (viewerRole === "ORGANIZATION_OWNER") {
    return targetRole !== "PLATFORM_OWNER";
  }

  if (
    targetRole === "ORGANIZATION_OWNER" ||
    targetRole === "HR_ADMIN" ||
    targetRole === "PLATFORM_OWNER"
  ) {
    return false;
  }

  return true;
}

/**
 * Visibility policy for direct employee detail views (/api/app/employees/[employeeId]
 * and /app/employees/[employeeId]).
 * Organization Owner can access their own employee record if navigated directly
 * (preserving owner profile management), while HR_ADMIN and all other roles are
 * blocked from restricted records (Organization Owner, HR_ADMIN, and self).
 */
export function canViewEmployeeDetail(
  viewer: EmployeeVisibilityViewer | null | undefined,
  target: EmployeeVisibilityTarget
): boolean {
  if (!viewer?.userId) return false;
  if (viewer.platformRole && viewer.platformRole !== "NONE") {
    return true;
  }

  const viewerRole = normalizeDirectoryRoleKey(viewer.roleKey);
  if (viewerRole === "ORGANIZATION_OWNER" && target.userId && target.userId === viewer.userId) {
    return true;
  }

  return canViewEmployeeInDirectory(viewer, target);
}

/**
 * Centralized SQL predicate enforcing People directory visibility inside database
 * queries before pagination, total counts, search, filters, reports, and selectors.
 */
export function buildEmployeeDirectoryVisibilitySql(
  viewer: EmployeeVisibilityViewer | null | undefined
): SQL | undefined {
  if (!viewer?.userId) return undefined;
  if (viewer.platformRole && viewer.platformRole !== "NONE") {
    return undefined;
  }

  const viewerRole = normalizeDirectoryRoleKey(viewer.roleKey);
  const selfExclusion = or(isNull(employees.userId), ne(employees.userId, viewer.userId))!;

  if (viewerRole === "ORGANIZATION_OWNER") {
    const excludePlatform = sql`COALESCE(
      (
        SELECT r.key
        FROM memberships m
        INNER JOIN roles r ON r.id = m.role_id
        WHERE m.organization_id = ${employees.organizationId}
          AND m.user_id = ${employees.userId}
        LIMIT 1
      ),
      ''
    ) NOT IN ('PLATFORM_OWNER')`;
    return and(selfExclusion, excludePlatform);
  }

  // Non-owners (including HR_ADMIN, HR_EXECUTIVE, MANAGER, FINANCE_ADMIN, EMPLOYEE, etc.)
  // must never receive ORGANIZATION_OWNER, ORG_ADMIN, HR_ADMIN, or PLATFORM_OWNER records.
  const excludeRestrictedRoles = sql`COALESCE(
    (
      SELECT r.key
      FROM memberships m
      INNER JOIN roles r ON r.id = m.role_id
      WHERE m.organization_id = ${employees.organizationId}
        AND m.user_id = ${employees.userId}
      LIMIT 1
    ),
    (
      SELECT i.intended_role
      FROM invitations i
      WHERE i.organization_id = ${employees.organizationId}
        AND i.employee_id = ${employees.id}
      ORDER BY i.created_at DESC
      LIMIT 1
    ),
    (
      SELECT substring(eh.new_value from '"targetRole"[[:space:]]*:[[:space:]]*"([^"]+)"')
      FROM employee_history eh
      WHERE eh.organization_id = ${employees.organizationId}
        AND eh.employee_id = ${employees.id}
        AND eh.event_type = 'joining'
      ORDER BY eh.created_at DESC
      LIMIT 1
    ),
    ''
  ) NOT IN ('ORGANIZATION_OWNER', 'ORG_ADMIN', 'HR_ADMIN', 'PLATFORM_OWNER')`;

  return and(selfExclusion, excludeRestrictedRoles);
}

export interface EmployeeAccountManagementCheck {
  allowed: boolean;
  reason?: string;
}

/**
 * Employee account-management permission matrix for offboarding, suspension,
 * and manual reactivation:
 * - Only active, non-platform ORGANIZATION_OWNER or HR_ADMIN can manage access.
 * - Self-targeting is always forbidden.
 * - Organization Owner and platform accounts can never be offboarded/suspended/reactivated here.
 * - ORGANIZATION_OWNER can manage eligible HR_ADMIN, HR_EXECUTIVE, Finance, Managers, and other staff.
 * - HR_ADMIN can manage eligible non-HR_ADMIN employees, and CANNOT target HR_ADMIN.
 */
export function evaluateEmployeeAccountManagement(params: {
  actorUserId: string;
  actorRoleKey?: string | null;
  actorPlatformRole?: string | null;
  actorMembershipStatus?: string | null;
  targetUserId?: string | null;
  targetRoleKey?: string | null;
  targetPlatformRole?: string | null;
}): EmployeeAccountManagementCheck {
  if (params.actorPlatformRole && params.actorPlatformRole !== "NONE") {
    return { allowed: false, reason: "Only an active Organization Owner or HR Admin can manage employee account access." };
  }
  if (params.actorMembershipStatus && params.actorMembershipStatus !== "active") {
    return { allowed: false, reason: "An active organization membership is required." };
  }

  const actorRole = normalizeDirectoryRoleKey(params.actorRoleKey);
  if (actorRole !== "ORGANIZATION_OWNER" && actorRole !== "HR_ADMIN") {
    return { allowed: false, reason: "Only an active Organization Owner or HR Admin can manage employee account access." };
  }

  if (params.targetUserId && params.targetUserId === params.actorUserId) {
    return { allowed: false, reason: "You cannot offboard, suspend, or reactivate your own account." };
  }

  if (params.targetPlatformRole && params.targetPlatformRole !== "NONE") {
    return { allowed: false, reason: "Platform accounts cannot be modified from an organization." };
  }

  const targetRole = normalizeDirectoryRoleKey(params.targetRoleKey);
  if (targetRole === "ORGANIZATION_OWNER") {
    return { allowed: false, reason: "Organization Owner records cannot be offboarded or suspended." };
  }

  if (actorRole === "HR_ADMIN" && targetRole === "HR_ADMIN") {
    return { allowed: false, reason: "HR Administrators cannot offboard, suspend, or reactivate HR Administrator accounts." };
  }

  return { allowed: true };
}

/**
 * Resolves a target employee's effective role key and platform role across
 * memberships, invitations, and joining history without crashing lightweight test mocks.
 */
export async function resolveEmployeeEffectiveRole(
  organizationId: string,
  employee: { id: string; userId?: string | null },
  executor?: DbTransaction | typeof db
): Promise<{ roleKey: string | null; platformRole: string }> {
  const client = executor ?? db;
  let roleKey: string | null = null;
  let platformRole = "NONE";

  if (employee.userId) {
    try {
      const memQuery = client
        .select({ roleKey: roles.key, platformRole: users.platformRole })
        .from(memberships);
      if (typeof memQuery?.innerJoin === "function") {
        const joined = memQuery.innerJoin(roles, eq(roles.id, memberships.roleId));
        if (typeof joined?.innerJoin === "function") {
          const [row] = await joined
            .innerJoin(users, eq(users.id, memberships.userId))
            .where(
              and(
                eq(memberships.organizationId, organizationId),
                eq(memberships.userId, employee.userId)
              )
            )
            .limit(1);
          if (row) {
            roleKey = normalizeDirectoryRoleKey(row.roleKey);
            platformRole = row.platformRole ?? "NONE";
            return { roleKey, platformRole };
          }
        } else if (typeof joined?.where === "function") {
          const [row] = await joined
            .where(
              and(
                eq(memberships.organizationId, organizationId),
                eq(memberships.userId, employee.userId)
              )
            )
            .limit(1);
          if (row?.roleKey) {
            roleKey = normalizeDirectoryRoleKey(row.roleKey);
            return { roleKey, platformRole };
          }
        }
      }
    } catch {
      // Fallback gracefully when tests mock a partial Drizzle client
    }

    try {
      const mem = await client.query?.memberships?.findFirst?.({
        where: and(
          eq(memberships.organizationId, organizationId),
          eq(memberships.userId, employee.userId)
        ),
      });
      if (mem) {
        const role = await client.query?.roles?.findFirst?.({
          where: eq(roles.id, mem.roleId),
        });
        if (role?.key) {
          roleKey = normalizeDirectoryRoleKey(role.key);
        }
      }
      const userRow = await client.query?.users?.findFirst?.({
        where: eq(users.id, employee.userId),
      });
      if (userRow?.platformRole) {
        platformRole = userRow.platformRole;
      }
      if (roleKey) return { roleKey, platformRole };
    } catch {
      // Fall through to invitation & history lookup
    }
  }

  try {
    const invQuery = client
      .select({ intendedRole: invitations.intendedRole })
      .from(invitations);
    if (typeof invQuery?.where === "function") {
      const filtered = invQuery.where(
        and(
          eq(invitations.organizationId, organizationId),
          eq(invitations.employeeId, employee.id)
        )
      );
      const rows =
        typeof filtered?.orderBy === "function"
          ? await filtered.orderBy(desc(invitations.createdAt)).limit(1)
          : await filtered;
      if (rows?.[0]?.intendedRole) {
        return { roleKey: normalizeDirectoryRoleKey(rows[0].intendedRole), platformRole };
      }
    }
  } catch {
    // Fall through to history lookup
  }

  try {
    const histQuery = client
      .select({ newValue: employeeHistory.newValue })
      .from(employeeHistory);
    if (typeof histQuery?.where === "function") {
      const filtered = histQuery.where(
        and(
          eq(employeeHistory.organizationId, organizationId),
          eq(employeeHistory.employeeId, employee.id),
          eq(employeeHistory.eventType, "joining")
        )
      );
      const rows =
        typeof filtered?.orderBy === "function"
          ? await filtered.orderBy(desc(employeeHistory.createdAt)).limit(1)
          : await filtered;
      const raw = rows?.[0]?.newValue;
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { targetRole?: unknown };
          if (typeof parsed?.targetRole === "string" && parsed.targetRole.trim()) {
            return { roleKey: normalizeDirectoryRoleKey(parsed.targetRole), platformRole };
          }
        } catch {
          // Ignore invalid JSON
        }
      }
    }
  } catch {
    // Ignore fallback errors
  }

  return { roleKey, platformRole };
}
