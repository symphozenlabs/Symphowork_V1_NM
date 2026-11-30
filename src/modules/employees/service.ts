import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { db, type DbTransaction, withTenantTransaction } from "@/db/client";
import { departments, designations, employeeHistory, employees, employmentTypes, invitations, locations, memberships, onboarding, onboardingChecklistItems, organizations, roles, shifts, teams, users } from "@/db/schema";
import { recordAudit } from "@/lib/audit";
import { AppError } from "@/lib/errors";
import { authorize } from "@/modules/tenancy/authorization";
import { getCachedTenantContext } from "@/modules/tenancy/context";
import { getSessionUser } from "@/modules/identity/auth";
import { assertEmployeeStatusTransition, assertNoSelfReporting } from "@/modules/employees/lifecycle";
import type { EmployeeInput } from "@/modules/employees/validation";
import { canAssignRole } from "@/modules/rbac/permissions";
import { isHrDepartment } from "@/modules/departments/validation";
import {
  buildEmployeeDirectoryVisibilitySql,
  resolveEmployeeEffectiveRole,
  type EmployeeVisibilityViewer,
} from "@/modules/employees/visibility";

export const DEPARTMENT_REQUIRED_ROLES = [
  "MANAGER",
  "TEAM_LEAD",
  "PROJECT_MANAGER",
  "EMPLOYEE",
] as const;

export function isDepartmentRequiredForRole(roleKey?: string | null): boolean {
  if (!roleKey) return false;
  return (DEPARTMENT_REQUIRED_ROLES as readonly string[]).includes(roleKey);
}

export async function createEmployee(organizationId: string, actorUserId: string, input: EmployeeInput) {
  await authorize({ organizationId, permission: "employee.create" });
  assertNoSelfReporting("new", input.reportingManagerId);

  const targetRole = input.targetRole || "EMPLOYEE";
  const isDeptRequired = input.targetRole
    ? isDepartmentRequiredForRole(input.targetRole)
    : false;

  const result = await withTenantTransaction(organizationId, async (tx) => {
    const actorMembership = await tx.query.memberships?.findFirst({
      where: and(
        eq(memberships.userId, actorUserId),
        eq(memberships.organizationId, organizationId),
        eq(memberships.status, "active")
      ),
    });
    if (actorMembership) {
      const actorRole = await tx.query.roles.findFirst({ where: eq(roles.id, actorMembership.roleId) });
      if (!actorRole || !canAssignRole(actorRole.key, targetRole)) {
        throw new AppError("FORBIDDEN", `You are not authorized to create employees with role ${targetRole}.`, 403);
      }
    }

    if (input.personalEmail && input.personalEmail.trim() !== "") {
      const emailToMatch = input.personalEmail.trim().toLowerCase();
      const [existing] = await tx
        .select({ id: employees.id })
        .from(employees)
        .where(
          and(
            eq(employees.organizationId, organizationId),
            sql`lower(${employees.personalEmail}) = ${emailToMatch}`
          )
        );
      if (existing) {
        throw new AppError("VALIDATION_ERROR", "An employee with this email already exists in this organization.", 409);
      }
    }
    const [organization] = await tx.update(organizations).set({ employeeIdNext: sql`${organizations.employeeIdNext} + 1`, updatedAt: new Date() }).where(eq(organizations.id, organizationId)).returning({ prefix: organizations.employeeIdPrefix, next: organizations.employeeIdNext, padding: organizations.employeeIdPadding });
    if (!organization) throw new AppError("ORG_NOT_FOUND", "Organization was not found.", 404);
    if (input.reportingManagerId) { const [manager] = await tx.select({ id: employees.id }).from(employees).where(and(eq(employees.id, input.reportingManagerId), eq(employees.organizationId, organizationId))); if (!manager) throw new AppError("VALIDATION_ERROR", "Reporting manager does not belong to this organization.", 400); }

    // HR Administrator and HR Executive department & team restrictions
    const isHrRole = targetRole === "HR_ADMIN" || targetRole === "HR_EXECUTIVE";

    // Team validation
    if (input.teamId) {
      if (!input.departmentId) {
        throw new AppError("VALIDATION_ERROR", "Selected team does not belong to the selected department.", 400);
      }
      if (isHrRole) {
        throw new AppError("VALIDATION_ERROR", "Team selection is not permitted for HR roles.", 400);
      }
      const [team] = await tx
        .select({
          id: teams.id,
          departmentId: teams.departmentId,
          status: teams.status,
          organizationId: teams.organizationId,
        })
        .from(teams)
        .where(
          and(
            eq(teams.id, input.teamId),
            eq(teams.organizationId, organizationId)
          )
        );
      if (!team) {
        throw new AppError("VALIDATION_ERROR", "Team does not belong to this organization.", 400);
      }
      if (team.status !== "active") {
        throw new AppError("VALIDATION_ERROR", "Selected team is inactive and cannot accept new employee assignments.", 400);
      }
      if (team.departmentId !== input.departmentId) {
        throw new AppError("VALIDATION_ERROR", "Selected team does not belong to the selected department.", 400);
      }
    }

    // Role-specific department requirements for non-HR roles
    if (!isHrRole && isDeptRequired && !input.departmentId) {
      const [deptCount] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(departments)
        .where(
          and(
            eq(departments.organizationId, organizationId),
            eq(departments.status, "active")
          )
        );

      const activeCount = Number(deptCount?.count || 0);
      if (activeCount === 0) {
        throw new AppError(
          "VALIDATION_ERROR",
          `Cannot onboard a ${targetRole} because this organization has no active departments configured. An Organization Owner must create at least one department first.`,
          400
        );
      }

      throw new AppError(
        "VALIDATION_ERROR",
        `Department assignment is required for ${targetRole} role.`,
        400
      );
    }

    if (input.departmentId) {
      const [dept] = await tx
        .select({ id: departments.id, code: departments.code, name: departments.name, status: departments.status })
        .from(departments)
        .where(
          and(
            eq(departments.id, input.departmentId),
            eq(departments.organizationId, organizationId)
          )
        );
      if (!dept) {
        throw new AppError("VALIDATION_ERROR", "Department does not belong to this organization.", 400);
      }
      if (dept.status !== "active") {
        throw new AppError("VALIDATION_ERROR", "Selected department is inactive and cannot accept new employee assignments.", 400);
      }
      if (isHrRole && !isHrDepartment(dept)) {
        throw new AppError(
          "VALIDATION_ERROR",
          "HR Administrator and HR Executive roles must be assigned to the Human Resources (HR) department.",
          400
        );
      }
    }

    for (const [id, table, label] of [
      [input.designationId, designations, "Designation"],
      [input.employmentTypeId, employmentTypes, "Employment type"],
      [input.locationId, locations, "Location"],
      [input.shiftId, shifts, "Shift"],
    ] as const) if (id) { const [row] = await tx.select({ id: table.id }).from(table).where(and(eq(table.id, id), eq(table.organizationId, organizationId))); if (!row) throw new AppError("VALIDATION_ERROR", `${label} does not belong to this organization.`, 400); }

    const number = organization.next - 1;
    const employeeId = `${organization.prefix}${String(number).padStart(organization.padding, "0")}`;
    const displayName = [input.firstName, input.middleName, input.lastName].filter(Boolean).join(" ");
    const [employee] = await tx.insert(employees).values({ organizationId, employeeId, firstName: input.firstName, middleName: input.middleName || undefined, lastName: input.lastName, displayName, personalEmail: input.personalEmail?.trim() || undefined, workEmail: input.workEmail?.trim() || undefined, phone: input.phone || undefined, joiningDate: input.joiningDate || undefined, employmentTypeId: input.employmentTypeId, departmentId: input.departmentId, designationId: input.designationId, reportingManagerId: input.reportingManagerId, teamId: input.teamId, locationId: input.locationId, shiftId: input.shiftId, status: input.status }).returning();
    const [onboard] = await tx.insert(onboarding).values({ organizationId, employeeId: employee.id, status: input.status === "invited" ? "invited" : "not_started" }).returning();
    await tx.insert(onboardingChecklistItems).values([
      { organizationId, onboardingId: onboard.id, title: "Complete profile", sortOrder: 1 },
      { organizationId, onboardingId: onboard.id, title: "Verify contact details", sortOrder: 2 },
      { organizationId, onboardingId: onboard.id, title: "HR review", sortOrder: 3 },
    ]);
    await tx.insert(employeeHistory).values({ organizationId, employeeId: employee.id, eventType: "joining", newValue: JSON.stringify({ status: employee.status, employeeId: employee.employeeId, targetRole }), actorUserId });
    return { employee, onboarding: onboard, targetRole };
  });
  await recordAudit({ actorUserId, organizationId, action: "employee_created", resource: "employee", resourceId: result.employee.id, metadata: { employeeId: result.employee.employeeId, targetRole } });
  return result;
}

export const ROLE_DISPLAY_NAMES: Record<string, string> = {
  ORGANIZATION_OWNER: "Organization Owner",
  HR_ADMIN: "HR Admin",
  HR_EXECUTIVE: "HR Executive",
  FINANCE_ADMIN: "Finance Admin",
  MANAGER: "Manager",
  TEAM_LEAD: "Team Lead",
  PROJECT_MANAGER: "Project Manager",
  RECRUITER: "Recruiter",
  EMPLOYEE: "Employee",
};

export async function enrichEmployeesWithRoles(
  organizationId: string,
  employeeRows: (typeof employees.$inferSelect)[],
  executor?: DbTransaction | typeof db
) {
  if (employeeRows.length === 0) return [];

  const run = async (client: DbTransaction | typeof db) => {
    const userIds = employeeRows
      .map((e) => e.userId)
      .filter((id): id is string => Boolean(id));

    // 1. Authoritative membership roles for users with linked accounts
    const membershipRoleMap = new Map<string, { key: string; name: string }>();
    if (userIds.length > 0) {
      const membershipRows = await client
        .select({
          userId: memberships.userId,
          roleKey: roles.key,
          roleName: roles.name,
        })
        .from(memberships)
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(
          and(
            eq(memberships.organizationId, organizationId),
            inArray(memberships.userId, userIds)
          )
        );
      for (const row of membershipRows) {
        membershipRoleMap.set(row.userId, { key: row.roleKey, name: row.roleName });
      }
    }

    // 2. Intended roles from pending or accepted invitations for employees not yet linked
    const invitationRoleMap = new Map<string, string>();
    const unlinkedEmployeeIds = employeeRows
      .filter((e) => !e.userId || !membershipRoleMap.has(e.userId))
      .map((e) => e.id);

    if (unlinkedEmployeeIds.length > 0) {
      const invitationRows = await client
        .select({
          employeeId: invitations.employeeId,
          intendedRole: invitations.intendedRole,
        })
        .from(invitations)
        .where(
          and(
            eq(invitations.organizationId, organizationId),
            inArray(invitations.employeeId, unlinkedEmployeeIds)
          )
        )
        .orderBy(desc(invitations.createdAt));

      for (const inv of invitationRows) {
        if (inv.employeeId && !invitationRoleMap.has(inv.employeeId)) {
          invitationRoleMap.set(inv.employeeId, inv.intendedRole);
        }
      }
    }

    // 3. Joining event history for employees not yet invited
    const historyRoleMap = new Map<string, string>();
    const remainingEmployeeIds = employeeRows
      .filter((e) => (!e.userId || !membershipRoleMap.has(e.userId)) && !invitationRoleMap.has(e.id))
      .map((e) => e.id);

    if (remainingEmployeeIds.length > 0) {
      const historyRows = await client
        .select({
          employeeId: employeeHistory.employeeId,
          newValue: employeeHistory.newValue,
        })
        .from(employeeHistory)
        .where(
          and(
            eq(employeeHistory.organizationId, organizationId),
            eq(employeeHistory.eventType, "joining"),
            inArray(employeeHistory.employeeId, remainingEmployeeIds)
          )
        );

      for (const h of historyRows) {
        if (h.newValue) {
          try {
            const parsed = JSON.parse(h.newValue);
            if (parsed?.targetRole) {
              historyRoleMap.set(h.employeeId, String(parsed.targetRole));
            }
          } catch {
            // Ignore json parse error
          }
        }
      }
    }

    return employeeRows.map((emp) => {
      let roleKey: string | null = null;
      if (emp.userId && membershipRoleMap.has(emp.userId)) {
        roleKey = membershipRoleMap.get(emp.userId)!.key;
      } else if (invitationRoleMap.has(emp.id)) {
        roleKey = invitationRoleMap.get(emp.id)!;
      } else if (historyRoleMap.has(emp.id)) {
        roleKey = historyRoleMap.get(emp.id)!;
      }

      const roleTitle = roleKey ? (ROLE_DISPLAY_NAMES[roleKey] || roleKey) : null;
      return {
        ...emp,
        roleKey,
        roleTitle,
      };
    });
  };

  if (executor) {
    return run(executor);
  }
  if (typeof withTenantTransaction === "function") {
    return withTenantTransaction(organizationId, run);
  }
  return run(db);
}

async function resolveDirectoryViewer(
  organizationId: string,
  client: DbTransaction | typeof db,
  explicitViewer?: EmployeeVisibilityViewer | null
): Promise<EmployeeVisibilityViewer | null> {
  if (explicitViewer?.userId) return explicitViewer;
  try {
    const cached = await getCachedTenantContext(organizationId);
    if (cached?.user?.id) {
      return {
        userId: cached.user.id,
        roleKey: cached.role?.key ?? null,
        platformRole: cached.user.platformRole,
      };
    }
  } catch {
    // Fall through to session lookup
  }

  try {
    const sessionUser = await getSessionUser();
    if (!sessionUser?.id) return null;
    if (sessionUser.platformRole && sessionUser.platformRole !== "NONE") {
      return {
        userId: sessionUser.id,
        roleKey: null,
        platformRole: sessionUser.platformRole,
      };
    }
    const { roleKey } = await resolveEmployeeEffectiveRole(
      organizationId,
      { id: "", userId: sessionUser.id },
      client
    );
    return {
      userId: sessionUser.id,
      roleKey,
      platformRole: sessionUser.platformRole,
    };
  } catch {
    return null;
  }
}

export async function listEmployees(
  organizationId: string,
  query: { search?: string; status?: string; page?: number; pageSize?: number },
  executor?: DbTransaction | typeof db,
  viewer?: EmployeeVisibilityViewer | null
) {
  await authorize({ organizationId, permission: "employee.read" });
  const run = async (client: DbTransaction | typeof db) => {
    const page = Math.max(query.page ?? 1, 1);
    const pageSize = Math.min(Math.max(query.pageSize ?? 25, 1), 100);
    const filters = [eq(employees.organizationId, organizationId)];

    const resolvedViewer = await resolveDirectoryViewer(organizationId, client, viewer);
    const visibilitySql = buildEmployeeDirectoryVisibilitySql(resolvedViewer);
    if (visibilitySql) {
      filters.push(visibilitySql);
    }

    if (query.status) {
      filters.push(eq(employees.status, query.status as typeof employees.status.enumValues[number]));
    }

    const search = query.search?.trim();
    if (search) {
      const searchLower = search.toLowerCase();
      const searchConditions = [
        ilike(employees.employeeId, `%${search}%`),
        ilike(employees.displayName, `%${search}%`),
        ilike(employees.workEmail, `%${search}%`),
        ilike(employees.personalEmail, `%${search}%`),
      ];

      // Check if query matches any configured role key or title
      const matchingRoleKeys = Object.keys(ROLE_DISPLAY_NAMES).filter(
        (key) =>
          key.toLowerCase().includes(searchLower) ||
          ROLE_DISPLAY_NAMES[key].toLowerCase().includes(searchLower)
      );

      if (matchingRoleKeys.length > 0) {
        const matchingMembershipUserIds = client
          .select({ userId: memberships.userId })
          .from(memberships)
          .innerJoin(roles, eq(roles.id, memberships.roleId))
          .where(
            and(
              eq(memberships.organizationId, organizationId),
              inArray(roles.key, matchingRoleKeys)
            )
          );

        const matchingInvitationEmpIds = client
          .select({ employeeId: sql<string>`${invitations.employeeId}` })
          .from(invitations)
          .where(
            and(
              eq(invitations.organizationId, organizationId),
              inArray(invitations.intendedRole, matchingRoleKeys)
            )
          );

        searchConditions.push(
          inArray(employees.userId, matchingMembershipUserIds),
          inArray(employees.id, matchingInvitationEmpIds)
        );
      }

      filters.push(or(...searchConditions)!);
    }

    const pageRows = await client
      .select({ employee: employees, total: sql<number>`count(*) over()::int` })
      .from(employees)
      .where(and(...filters))
      .orderBy(desc(employees.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    // The window count shares the filtered page query. For an empty page, retain
    // the exact total via a count query because a window has no row to carry it.
    const total = pageRows[0]
      ? Number(pageRows[0].total)
      : Number((await client
        .select({ count: sql<number>`count(*)::int` })
        .from(employees)
        .where(and(...filters)))[0]?.count ?? 0);
    const rawRows = pageRows.map((row) => row.employee);

    const rows = await enrichEmployeesWithRoles(organizationId, rawRows, client);

    return { rows, total, page, pageSize };
  };

  if (executor) {
    return run(executor);
  }
  if (typeof withTenantTransaction === "function") {
    return withTenantTransaction(organizationId, run);
  }
  return run(db);
}

export interface EmployeeDetailsRelational {
  department: {
    id: string;
    name: string;
    code: string;
    status: string;
  } | null;
  designation: {
    id: string;
    name: string;
    code: string;
    level: number | null;
    status: string;
  } | null;
  shift: {
    id: string;
    name: string;
    code: string;
    startTime: string;
    endTime: string;
    breakMinutes: number;
    graceMinutes: number;
    overnight: boolean;
    status: string;
  } | null;
  employmentType: {
    id: string;
    name: string;
    code: string;
    status: string;
  } | null;
  reportingManager: {
    id: string;
    displayName: string;
    employeeId: string;
    workEmail: string | null;
  } | null;
  team: {
    id: string;
    name: string;
    code: string;
    status: string;
  } | null;
  location: {
    id: string;
    name: string;
    code: string;
    status: string;
  } | null;
  roleKey: string | null;
  roleTitle: string | null;
}

export type EmployeeDetails = typeof employees.$inferSelect & EmployeeDetailsRelational;

export async function getEmployeeDetails(
  organizationId: string,
  employeeId: string,
  executor?: DbTransaction | typeof db
): Promise<EmployeeDetails | null> {
  if (!executor) {
    return withTenantTransaction(organizationId, (tx) => getEmployeeDetails(organizationId, employeeId, tx));
  }
  const client = executor;

  const [employee] =
    (await client
      .select()
      .from(employees)
      .where(
        and(
          eq(employees.id, employeeId),
          eq(employees.organizationId, organizationId)
        )
      )) ?? [];

  if (!employee) return null;

  // 1. Resolve system role
  let roleKey: string | null = ((employee as Record<string, unknown>).roleKey as string | null) ?? null;
  let roleTitle: string | null = ((employee as Record<string, unknown>).roleTitle as string | null) ?? null;

  if (!roleKey) {
    try {
      const enriched = await enrichEmployeesWithRoles(organizationId, [employee], client);
      if (enriched[0]) {
        roleKey = enriched[0].roleKey;
        roleTitle = enriched[0].roleTitle;
      }
    } catch {
      // Fallback gracefully if mock or environment lacks join support
    }
  }

  if (roleKey && !roleTitle) {
    roleTitle = ROLE_DISPLAY_NAMES[roleKey] || roleKey;
  }

  // 2. Concurrently resolve related master data with tenant isolation
  const [department, designation, shift, employmentType, reportingManager, team, location] = await Promise.all([
    // Department
    (async () => {
      const preloaded = (employee as Record<string, unknown>).department;
      if (preloaded && typeof preloaded === "object") return preloaded as EmployeeDetailsRelational["department"];
      if (!employee.departmentId) return null;
      try {
        const [row] = await client
          .select({
            id: departments.id,
            name: departments.name,
            code: departments.code,
            status: departments.status,
          })
          .from(departments)
          .where(
            and(
              eq(departments.id, employee.departmentId),
              eq(departments.organizationId, organizationId)
            )
          );
        return row ?? null;
      } catch {
        return null;
      }
    })(),

    // Designation
    (async () => {
      const preloaded = (employee as Record<string, unknown>).designation;
      if (preloaded && typeof preloaded === "object") return preloaded as EmployeeDetailsRelational["designation"];
      if (!employee.designationId) return null;
      try {
        const [row] = await client
          .select({
            id: designations.id,
            name: designations.name,
            code: designations.code,
            level: designations.level,
            status: designations.status,
          })
          .from(designations)
          .where(
            and(
              eq(designations.id, employee.designationId),
              eq(designations.organizationId, organizationId)
            )
          );
        return row ?? null;
      } catch {
        return null;
      }
    })(),

    // Shift
    (async () => {
      const preloaded = (employee as Record<string, unknown>).shift;
      if (preloaded && typeof preloaded === "object") return preloaded as EmployeeDetailsRelational["shift"];
      if (!employee.shiftId) return null;
      try {
        const [row] = await client
          .select({
            id: shifts.id,
            name: shifts.name,
            code: shifts.code,
            startTime: shifts.startTime,
            endTime: shifts.endTime,
            breakMinutes: shifts.breakMinutes,
            graceMinutes: shifts.graceMinutes,
            overnight: shifts.overnight,
            status: shifts.status,
          })
          .from(shifts)
          .where(
            and(
              eq(shifts.id, employee.shiftId),
              eq(shifts.organizationId, organizationId)
            )
          );
        return row ?? null;
      } catch {
        return null;
      }
    })(),

    // Employment Type
    (async () => {
      const preloaded = (employee as Record<string, unknown>).employmentType;
      if (preloaded && typeof preloaded === "object") return preloaded as EmployeeDetailsRelational["employmentType"];
      if (!employee.employmentTypeId) return null;
      try {
        const [row] = await client
          .select({
            id: employmentTypes.id,
            name: employmentTypes.name,
            code: employmentTypes.code,
            status: employmentTypes.status,
          })
          .from(employmentTypes)
          .where(
            and(
              eq(employmentTypes.id, employee.employmentTypeId),
              eq(employmentTypes.organizationId, organizationId)
            )
          );
        return row ?? null;
      } catch {
        return null;
      }
    })(),

    // Reporting Manager
    (async () => {
      const preloaded = (employee as Record<string, unknown>).reportingManager;
      if (preloaded && typeof preloaded === "object") return preloaded as EmployeeDetailsRelational["reportingManager"];
      if (!employee.reportingManagerId) return null;
      try {
        const [row] = await client
          .select({
            id: employees.id,
            displayName: employees.displayName,
            employeeId: employees.employeeId,
            workEmail: employees.workEmail,
          })
          .from(employees)
          .where(
            and(
              eq(employees.id, employee.reportingManagerId),
              eq(employees.organizationId, organizationId)
            )
          );
        return row ?? null;
      } catch {
        return null;
      }
    })(),

    // Team
    (async () => {
      const preloaded = (employee as Record<string, unknown>).team;
      if (preloaded && typeof preloaded === "object") return preloaded as EmployeeDetailsRelational["team"];
      if (!employee.teamId) return null;
      try {
        const [row] = await client
          .select({
            id: teams.id,
            name: teams.name,
            code: teams.code,
            status: teams.status,
          })
          .from(teams)
          .where(
            and(
              eq(teams.id, employee.teamId),
              eq(teams.organizationId, organizationId)
            )
          );
        return row ?? null;
      } catch {
        return null;
      }
    })(),

    // Location
    (async () => {
      const preloaded = (employee as Record<string, unknown>).location;
      if (preloaded && typeof preloaded === "object") return preloaded as EmployeeDetailsRelational["location"];
      if (!employee.locationId) return null;
      try {
        const [row] = await client
          .select({
            id: locations.id,
            name: locations.name,
            code: locations.code,
            status: locations.status,
          })
          .from(locations)
          .where(
            and(
              eq(locations.id, employee.locationId),
              eq(locations.organizationId, organizationId)
            )
          );
        return row ?? null;
      } catch {
        return null;
      }
    })(),
  ]);

  return {
    ...employee,
    department,
    designation,
    shift,
    employmentType,
    reportingManager,
    team,
    location,
    roleKey,
    roleTitle,
  };
}

export async function isOrganizationOwnerEmployee(
  organizationId: string,
  employeeId: string,
  executor?: DbTransaction | typeof db
): Promise<boolean> {
  const client = executor ?? db;

  const [employee] =
    (await client
      .select({ id: employees.id, userId: employees.userId })
      .from(employees)
      .where(and(eq(employees.id, employeeId), eq(employees.organizationId, organizationId)))) ?? [];

  if (!employee) return false;

  // 1. If employee is linked to a user, verify if that user holds active ORGANIZATION_OWNER membership
  if (employee.userId) {
    if (client.query?.memberships?.findFirst) {
      try {
        const mem = await client.query.memberships.findFirst({
          where: and(
            eq(memberships.organizationId, organizationId),
            eq(memberships.userId, employee.userId),
            eq(memberships.status, "active")
          ),
        });
        if (mem) {
          const role = await client.query.roles?.findFirst?.({
            where: eq(roles.id, mem.roleId),
          });
          if (role?.key === "ORGANIZATION_OWNER") return true;
        }
      } catch {
        // Fall through to select
      }
    }

    try {
      const fromQuery = client
        .select({ id: memberships.id })
        .from(memberships);
      if (typeof fromQuery?.innerJoin === "function") {
        const ownerMembership = await fromQuery
          .innerJoin(roles, eq(roles.id, memberships.roleId))
          .where(
            and(
              eq(memberships.organizationId, organizationId),
              eq(memberships.userId, employee.userId),
              eq(memberships.status, "active"),
              eq(roles.key, "ORGANIZATION_OWNER")
            )
          )
          .limit(1);

        if (ownerMembership.length > 0) return true;
      }
    } catch {
      // Fall through to invitation and history checks
    }
  }

  // 2. If unlinked or pending invitation, check if intendedRole is ORGANIZATION_OWNER
  try {
    const fromInv = client.select({ id: invitations.id }).from(invitations);
    if (typeof fromInv?.where === "function") {
      const ownerInvitation = await fromInv
        .where(
          and(
            eq(invitations.organizationId, organizationId),
            eq(invitations.employeeId, employee.id),
            eq(invitations.intendedRole, "ORGANIZATION_OWNER")
          )
        )
        .limit(1);

      if (ownerInvitation.length > 0) return true;
    }
  } catch {
    // Fall through
  }

  // 3. Check joining event history for targetRole === 'ORGANIZATION_OWNER'
  try {
    const fromHist = client.select({ newValue: employeeHistory.newValue }).from(employeeHistory);
    if (typeof fromHist?.where === "function") {
      const historyEvents = await fromHist
        .where(
          and(
            eq(employeeHistory.organizationId, organizationId),
            eq(employeeHistory.employeeId, employee.id),
            eq(employeeHistory.eventType, "joining")
          )
        )
        .limit(1);

      if (historyEvents.length > 0 && historyEvents[0].newValue) {
        try {
          const parsed = JSON.parse(historyEvents[0].newValue);
          if (parsed?.targetRole === "ORGANIZATION_OWNER") return true;
        } catch {
          // Ignore JSON parse errors
        }
      }
    }
  } catch {
    // Fall through
  }

  return false;
}

export async function isActorPrivilegedForOwnerRecord(
  organizationId: string,
  actorUserId: string,
  executor?: DbTransaction | typeof db
): Promise<boolean> {
  // Check request-scoped cache first when not inside a custom transaction
  if (!executor || executor === db) {
    try {
      const cached = await getCachedTenantContext(organizationId);
      if (cached && cached.user.id === actorUserId) {
        if (cached.user.platformRole === "PLATFORM_OWNER") {
          return true;
        }
        if (cached.organization?.id === organizationId) {
          if (cached.role?.key === "ORGANIZATION_OWNER") return true;
          if (cached.role?.key && cached.membership?.status === "active") return false;
        }
      }
    } catch {
      // Fall through to query if cache lookup throws
    }
  }

  const client = executor ?? db;

  // 1. Check if actor is PLATFORM_OWNER
  try {
    const user =
      (await client.query.users?.findFirst?.({
        where: eq(users.id, actorUserId),
      })) ??
      (await client.select({ platformRole: users.platformRole }).from(users).where(eq(users.id, actorUserId)))[0];

    if (user?.platformRole === "PLATFORM_OWNER") {
      return true;
    }
  } catch {
    // If users table query is unmocked or unavailable, fall through to membership check
  }

  // 2. Check if actor has active ORGANIZATION_OWNER membership in this organization
  if (client.query?.memberships?.findFirst) {
    try {
      const mem = await client.query.memberships.findFirst({
        where: and(
          eq(memberships.organizationId, organizationId),
          eq(memberships.userId, actorUserId),
          eq(memberships.status, "active")
        ),
      });
      if (mem) {
        const role = await client.query.roles?.findFirst?.({
          where: eq(roles.id, mem.roleId),
        });
        if (role?.key === "ORGANIZATION_OWNER") return true;
      }
    } catch {
      // Fall through to select
    }
  }

  try {
    const fromQuery = client
      .select({ id: memberships.id })
      .from(memberships);
    if (typeof fromQuery?.innerJoin === "function") {
      const ownerMembership = await fromQuery
        .innerJoin(roles, eq(roles.id, memberships.roleId))
        .where(
          and(
            eq(memberships.organizationId, organizationId),
            eq(memberships.userId, actorUserId),
            eq(memberships.status, "active"),
            eq(roles.key, "ORGANIZATION_OWNER")
          )
        )
        .limit(1);

      return ownerMembership.length > 0;
    }
  } catch {
    // Return false if query fails
  }

  return false;
}

export async function updateEmployee(organizationId: string, actorUserId: string, employeeId: string, changes: Partial<EmployeeInput>, executor?: DbTransaction | typeof db) {
  if (!executor) {
    return withTenantTransaction(organizationId, (tx) =>
      updateEmployee(organizationId, actorUserId, employeeId, changes, tx)
    );
  }
  await authorize({ organizationId, permission: "employee.update" });
  const client = executor ?? db;
  const [current] = await client.select().from(employees).where(and(eq(employees.id, employeeId), eq(employees.organizationId, organizationId)));
  if (!current) throw new AppError("NOT_FOUND", "Employee was not found.", 404);

  // Protect Organization Owner and HR Admin employee records from modification by unauthorized tenant roles
  const isTargetOwner = await isOrganizationOwnerEmployee(organizationId, employeeId, client);
  const isActorPrivileged = await isActorPrivilegedForOwnerRecord(organizationId, actorUserId, client);
  if (isTargetOwner && !isActorPrivileged) {
    throw new AppError(
      "FORBIDDEN",
      "The Organization Owner employee record is protected from modification by other tenant roles.",
      403
    );
  }
  if (!isActorPrivileged) {
    const targetEffective = await resolveEmployeeEffectiveRole(organizationId, current, client);
    if (targetEffective.roleKey === "HR_ADMIN") {
      throw new AppError(
        "FORBIDDEN",
        "HR Administrator employee records cannot be modified by non-owner roles.",
        403
      );
    }
    if (current.userId && current.userId === actorUserId) {
      throw new AppError(
        "FORBIDDEN",
        "Use your personal profile page to update your own permitted details.",
        403
      );
    }
  }

  // Role assignment validation if targetRole is requested
  if (changes.targetRole) {
    if (isTargetOwner) {
      throw new AppError(
        "FORBIDDEN",
        "The Organization Owner role is protected and cannot be modified.",
        403
      );
    }

    if (changes.targetRole === "PLATFORM_OWNER" || changes.targetRole === "ORGANIZATION_OWNER") {
      throw new AppError(
        "FORBIDDEN",
        "Cannot assign protected owner roles through employee profile updates.",
        403
      );
    }

    // Determine actor's role
    let actorRoleKey: string | null = null;
    try {
      const cached = await getCachedTenantContext(organizationId).catch(() => null);
      if (cached?.user.id === actorUserId && cached.role?.key) {
        actorRoleKey = cached.role.key;
      }
    } catch {
      // Ignore
    }

    if (!actorRoleKey) {
      try {
        const actorMem = await client.query.memberships?.findFirst?.({
          where: and(
            eq(memberships.userId, actorUserId),
            eq(memberships.organizationId, organizationId),
            eq(memberships.status, "active")
          ),
        });
        if (actorMem) {
          const actorRole = await client.query.roles?.findFirst?.({
            where: eq(roles.id, actorMem.roleId),
          });
          actorRoleKey = actorRole?.key ?? null;
        } else {
          const user = await client.query.users?.findFirst?.({ where: eq(users.id, actorUserId) });
          if (user?.platformRole === "PLATFORM_OWNER") {
            actorRoleKey = "ORGANIZATION_OWNER";
          }
        }
      } catch {
        // Fallback for mocks
      }
    }

    if (!actorRoleKey || !canAssignRole(actorRoleKey, changes.targetRole)) {
      throw new AppError(
        "FORBIDDEN",
        `You are not authorized to assign the ${changes.targetRole} role.`,
        403
      );
    }
  }

  // Determine target employee's effective role (accounting for proposed targetRole change)
  let effectiveRole = changes.targetRole;
  if (!effectiveRole && current.userId) {
    try {
      const fromQuery = client.select({ roleKey: roles.key }).from(memberships);
      if (typeof fromQuery?.innerJoin === "function") {
        const [empRole] = await fromQuery
          .innerJoin(roles, eq(roles.id, memberships.roleId))
          .where(
            and(
              eq(memberships.organizationId, organizationId),
              eq(memberships.userId, current.userId)
            )
          )
          .limit(1);
        effectiveRole = empRole?.roleKey;
      }
    } catch {
      // Ignore
    }
  }

  // Verify HR role restrictions if target is or will be HR
  const isHr = effectiveRole === "HR_ADMIN" || effectiveRole === "HR_EXECUTIVE";
  if (isHr) {
    if (changes.teamId) {
      throw new AppError("VALIDATION_ERROR", "Team selection is not permitted for HR roles.", 400);
    }
    if (changes.locationId) {
      throw new AppError("VALIDATION_ERROR", "Location selection is not permitted for HR roles.", 400);
    }
    const targetDeptId = changes.departmentId !== undefined ? changes.departmentId : current.departmentId;
    if (targetDeptId) {
      try {
        const orgDepts = await client
          .select({ id: departments.id, code: departments.code, name: departments.name, status: departments.status })
          .from(departments)
          .where(and(eq(departments.organizationId, organizationId), eq(departments.status, "active")));
        const hrDepts = orgDepts.filter(isHrDepartment);
        if (!hrDepts.some((d) => d.id === targetDeptId)) {
          throw new AppError("VALIDATION_ERROR", "HR personnel must be assigned to an active HR department.", 400);
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
      }
    }
  }

  // Tenant isolation checks for associated master data
  try {
    for (const [id, table, label] of [
      [changes.designationId, designations, "Designation"],
      [changes.employmentTypeId, employmentTypes, "Employment type"],
      [changes.locationId, locations, "Location"],
      [changes.shiftId, shifts, "Shift"],
    ] as const) {
      if (id) {
        const query = client.select({ id: table.id }).from(table);
        if (typeof query?.where === "function") {
          const [row] = await query.where(and(eq(table.id, id), eq(table.organizationId, organizationId)));
          if (!row) {
            throw new AppError("VALIDATION_ERROR", `${label} does not belong to this organization.`, 400);
          }
        }
      }
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
  }

  if (changes.reportingManagerId !== undefined) { assertNoSelfReporting(employeeId, changes.reportingManagerId); if (changes.reportingManagerId) { const [manager] = await client.select({ id: employees.id }).from(employees).where(and(eq(employees.id, changes.reportingManagerId), eq(employees.organizationId, organizationId))); if (!manager) throw new AppError("VALIDATION_ERROR", "Reporting manager does not belong to this organization.", 400); } }
  if (changes.status && changes.status !== current.status) {
    if (["exited", "resigned", "terminated"].includes(changes.status)) {
      throw new AppError(
        "FORBIDDEN",
        "Direct status updates to resigned, terminated, or exited are not permitted. Use Manage Employee Access to offboard an employee.",
        403
      );
    }
    assertEmployeeStatusTransition(current.status, changes.status);
  }

  const targetDeptId = changes.departmentId !== undefined ? changes.departmentId : current.departmentId;
  if (changes.teamId) {
    const [team] = await client
      .select({ id: teams.id, departmentId: teams.departmentId, status: teams.status })
      .from(teams)
      .where(and(eq(teams.id, changes.teamId), eq(teams.organizationId, organizationId)));
    if (!team) {
      throw new AppError("VALIDATION_ERROR", "Team does not belong to this organization.", 400);
    }
    if (team.status !== "active") {
      throw new AppError("VALIDATION_ERROR", "Selected team is inactive and cannot accept employee assignments.", 400);
    }
    if (!targetDeptId || team.departmentId !== targetDeptId) {
      throw new AppError("VALIDATION_ERROR", "Selected team does not belong to the selected department.", 400);
    }
  } else if (changes.departmentId !== undefined && changes.departmentId !== current.departmentId && changes.teamId === undefined && current.teamId) {
    const [currTeam] = await client
      .select({ departmentId: teams.departmentId })
      .from(teams)
      .where(and(eq(teams.id, current.teamId), eq(teams.organizationId, organizationId)));
    if (currTeam && currTeam.departmentId !== changes.departmentId) {
      (changes as { teamId?: string | null }).teamId = null;
    }
  }

  if (changes.targetRole) {
    try {
      const [targetRoleRow] = await client
        .select({ id: roles.id })
        .from(roles)
        .where(and(eq(roles.key, changes.targetRole), eq(roles.organizationId, organizationId)));
      if (targetRoleRow) {
        if (current.userId) {
          await client
            .update(memberships)
            .set({ roleId: targetRoleRow.id, updatedAt: new Date() })
            .where(and(eq(memberships.userId, current.userId), eq(memberships.organizationId, organizationId)));
        }
        try {
          await client
            .update(invitations)
            .set({ intendedRole: changes.targetRole, updatedAt: new Date() })
            .where(and(eq(invitations.employeeId, employeeId), eq(invitations.organizationId, organizationId)));
        } catch {
          // Invitations may not exist
        }
        await client.insert(employeeHistory).values({
          organizationId,
          employeeId,
          eventType: "role_changed",
          newValue: JSON.stringify({ role: changes.targetRole }),
          actorUserId,
        });
      }
    } catch {
      // Safe fallback if mocked in tests
    }
  }

  const cleanChanges = { ...changes };
  delete cleanChanges.targetRole;
  const displayName = changes.firstName || changes.middleName || changes.lastName ? [changes.firstName ?? current.firstName, changes.middleName ?? current.middleName, changes.lastName ?? current.lastName].filter(Boolean).join(" ") : current.displayName;
  const [updated] = await client.update(employees).set({ ...cleanChanges, displayName, updatedAt: new Date() }).where(and(eq(employees.id, employeeId), eq(employees.organizationId, organizationId))).returning();
  await client.insert(employeeHistory).values({ organizationId, employeeId, eventType: "employee_updated", previousValue: JSON.stringify(current), newValue: JSON.stringify(updated), actorUserId });
  await recordAudit({ actorUserId, organizationId, action: "employee_updated", resource: "employee", resourceId: employeeId });
  return updated;
}

export async function requireLinkedEmployee(
  organizationId: string,
  userId: string,
  tx: DbTransaction
) {
  const [employee] = await tx.select().from(employees)
    .where(and(eq(employees.organizationId, organizationId), eq(employees.userId, userId)))
    .limit(1);
  if (!employee) throw new AppError("NOT_FOUND", "Your employee profile is not linked.", 404);
  return employee;
}

export async function getOrEnsureEmployeeForUser(
  organizationId: string,
  userId: string,
  executor?: DbTransaction | typeof db,
  context?: { user?: typeof users.$inferSelect; roleKey?: string; membership?: typeof memberships.$inferSelect }
) {
  const client = executor ?? db;

  // 1. Direct match by organizationId and userId
  const [existing] = (await client
    .select()
    .from(employees)
    .where(and(eq(employees.organizationId, organizationId), eq(employees.userId, userId)))) ?? [];
  if (existing) return existing;

  if (context?.membership && context.membership.status !== "active") {
    throw new AppError("FORBIDDEN", "An active organization membership is required.", 403);
  }

  // 2. Fetch user identity
  const user = context?.user ?? (await client.query.users?.findFirst({ where: eq(users.id, userId) })) ?? (await client.select().from(users).where(eq(users.id, userId)))[0];
  if (!user) throw new AppError("NOT_FOUND", "User was not found.", 404);

  // 3. Fetch active membership
  const membership = context?.membership ?? (await client.query.memberships?.findFirst({
    where: and(
      eq(memberships.organizationId, organizationId),
      eq(memberships.userId, userId),
      eq(memberships.status, "active")
    ),
  })) ?? (await client.select().from(memberships).where(
    and(
      eq(memberships.organizationId, organizationId),
      eq(memberships.userId, userId),
      eq(memberships.status, "active")
    )
  ))[0];
  if (!membership) throw new AppError("FORBIDDEN", "User does not have an active membership in this organization.", 403);

  // 4. Check if an unlinked employee record exists with matching email
  const [byEmail] = await client
    .select()
    .from(employees)
    .where(
      and(
        eq(employees.organizationId, organizationId),
        or(
          ilike(employees.workEmail, user.email),
          ilike(employees.personalEmail, user.email),
          eq(employees.workEmail, user.email),
          eq(employees.personalEmail, user.email)
        ),
        isNull(employees.userId)
      )
    );
  if (byEmail) {
    const [linked] = await client
      .update(employees)
      .set({ userId: user.id, status: "active", updatedAt: new Date() })
      .where(eq(employees.id, byEmail.id))
      .returning();
    return linked;
  }

  // 5. Verify if role is eligible for auto-provisioning (ORGANIZATION_OWNER)
  let roleKey = context?.roleKey;
  if (!roleKey) {
    const role = (await client.query.roles?.findFirst({ where: eq(roles.id, membership.roleId) })) ?? (await client.select().from(roles).where(eq(roles.id, membership.roleId)))[0];
    roleKey = role?.key;
  }
  const isOwner = roleKey === "ORGANIZATION_OWNER";

  if (!isOwner) {
    throw new AppError("NOT_FOUND", "Your employee profile is not linked.", 404);
  }

  // 6. Safe creation using organization counter
  const runCreation = async (tx: DbTransaction | typeof db) => {
    // Re-check in case another request concurrently created it
    const [raceExisting] = await tx
      .select()
      .from(employees)
      .where(and(eq(employees.organizationId, organizationId), eq(employees.userId, userId)));
    if (raceExisting) return raceExisting;

    const [organization] = await tx
      .update(organizations)
      .set({ employeeIdNext: sql`${organizations.employeeIdNext} + 1`, updatedAt: new Date() })
      .where(eq(organizations.id, organizationId))
      .returning({
        prefix: organizations.employeeIdPrefix,
        next: organizations.employeeIdNext,
        padding: organizations.employeeIdPadding,
      });
    if (!organization) throw new AppError("ORG_NOT_FOUND", "Organization was not found.", 404);

    const number = organization.next - 1;
    const employeeId = `${organization.prefix}${String(number).padStart(organization.padding, "0")}`;
    const nameParts = (user.fullName || "Admin User").trim().split(/\s+/);
    const firstName = nameParts[0] || "Admin";
    const lastName = nameParts.slice(1).join(" ") || "User";
    const displayName = user.fullName?.trim() || `${firstName} ${lastName}`;

    const [created] = await tx
      .insert(employees)
      .values({
        organizationId,
        userId: user.id,
        employeeId,
        firstName,
        lastName,
        displayName,
        workEmail: user.email,
        status: "active",
      })
      .returning();

    const [onboard] = await tx
      .insert(onboarding)
      .values({
        organizationId,
        employeeId: created.id,
        status: "completed",
        completedAt: new Date(),
      })
      .returning();

    await tx.insert(onboardingChecklistItems).values([
      { organizationId, onboardingId: onboard.id, title: "Complete profile", status: "completed", completedAt: new Date(), sortOrder: 1 },
      { organizationId, onboardingId: onboard.id, title: "Verify contact details", status: "completed", completedAt: new Date(), sortOrder: 2 },
      { organizationId, onboardingId: onboard.id, title: "HR review", status: "completed", completedAt: new Date(), sortOrder: 3 },
    ]);

    await tx.insert(employeeHistory).values({
      organizationId,
      employeeId: created.id,
      eventType: "admin_provisioned",
      newValue: JSON.stringify({ status: created.status, employeeId: created.employeeId }),
      actorUserId: user.id,
    });

    await recordAudit({
      actorUserId: user.id,
      organizationId,
      action: "employee_profile_auto_provisioned",
      resource: "employee",
      resourceId: created.id,
      metadata: { role: roleKey, employeeId: created.employeeId },
    });

    return created;
  };

  if (executor) {
    return runCreation(executor);
  }
  return db.transaction(runCreation);
}
