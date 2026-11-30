import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";
import { hashPassword, hashToken } from "@/lib/crypto";
import { ALL_PERMISSION_KEYS, ROLE_PERMISSIONS } from "@/modules/rbac/permissions";

const state = vi.hoisted(() => ({
  pg: null as PGlite | null,
  pgDb: null as ReturnType<typeof drizzle<typeof schema>> | null,
  cookiesObj: {
    get: (_name: string) => undefined as string | undefined,
    set: () => {},
    delete: () => {},
  },
  requestObj: new Request("http://localhost:4173/api/app/employees"),
}));

vi.mock("$app/server", () => ({
  getRequestEvent: () => ({
    cookies: state.cookiesObj,
    request: state.requestObj,
    locals: {},
    url: new URL(state.requestObj.url),
  }),
}));

vi.mock("@/lib/server/database", () => ({
  database: () => {
    if (!state.pgDb) throw new Error("PGlite DB is not initialized.");
    return state.pgDb;
  },
}));

vi.mock("$lib/server/database", () => ({
  database: () => {
    if (!state.pgDb) throw new Error("PGlite DB is not initialized.");
    return state.pgDb;
  },
}));

vi.mock("@/db/client", () => ({
  db: new Proxy(
    {},
    {
      get(_target, property) {
        if (!state.pgDb) throw new Error("PGlite DB is not initialized.");
        const instance = state.pgDb;
        const value = Reflect.get(instance, property, instance);
        return typeof value === "function" ? value.bind(instance) : value;
      },
    }
  ),
  sql: vi.fn(),
  withUserTransaction: async <T>(userId: string, callback: (tx: unknown) => Promise<T>): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_user_id', ${userId}, true)`);
      return callback(tx);
    });
  },
  withTenantTransaction: async <T>(
    organizationId: string,
    callback: (tx: unknown) => Promise<T>
  ): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_organization_id', ${organizationId}, true)`);
      return callback(tx);
    });
  },
  withTenantUserTransaction: async <T>(
    organizationId: string,
    userId: string,
    callback: (tx: unknown) => Promise<T>
  ): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_organization_id', ${organizationId}, true)`);
      await tx.execute(drizzleSql`select set_config('app.current_user_id', ${userId}, true)`);
      return callback(tx);
    });
  },
  withPlatformTransaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.is_platform_owner', 'true', true)`);
      return callback(tx);
    });
  },
  withInvitationTokenTransaction: async <T>(
    tokenHash: string,
    callback: (tx: unknown) => Promise<T>
  ): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_invitation_token_hash', ${tokenHash}, true)`);
      return callback(tx);
    });
  },
}));

import { handle as hooksHandle } from "@/hooks.server";
import { GET as listEmployeesRoute } from "$lib/server/api/app/employees/route";
import { GET as getEmployeeRoute, PATCH as patchEmployeeRoute } from "$lib/server/api/app/employees/[employeeId]/route";
import { GET as getDirectoryRoute } from "$lib/server/api/app/directory/route";
import { GET as getAtsEmployeeOptionsRoute } from "$lib/server/api/app/ats/employee-options/route";
import { GET as getReportsRoute, POST as postReportsRoute } from "$lib/server/api/app/reports/route";
import { POST as postSuspend } from "$lib/server/api/app/employees/[employeeId]/suspend/route";
import { POST as postReactivate } from "$lib/server/api/app/employees/[employeeId]/reactivate/route";
import { GET as getOwnerAudit } from "$lib/server/api/app/employees/audit/route";
import { GET as getNotifications } from "$lib/server/api/app/notifications/route";
import { POST as postLogout } from "$lib/server/api/auth/logout/route";
import { authenticate } from "@/modules/identity/auth";
import { createRequestCacheStore } from "@/lib/server/request-cache";
import { resolveContext } from "@/lib/server/context";
import { load as loadDashboard } from "@/routes/app/+page.server";
import { load as loadEmployeeProfile } from "@/routes/app/employees/[employeeId]/+page.server";
import { load as loadOffboardedPage } from "@/routes/account/offboarded/+page.server";
import { load as loadSuspendedPage } from "@/routes/account/suspended/+page.server";
import { POST as postOffboard } from "@/routes/api/app/employees/[employeeId]/offboard/+server";

function switchSession(token: string | undefined, url = "http://localhost:4173/api/app/employees") {
  state.requestObj = new Request(url);
  state.cookiesObj = {
    get: (name: string) => (name === "symphowork_session" ? token : undefined),
    set: () => {},
    delete: () => {},
  };
}

async function runMigrations(pg: PGlite) {
  const journalPath = resolve(process.cwd(), "drizzle/meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: Array<{ tag: string }>;
  };

  await pg.exec(`
    DO $$ BEGIN
      CREATE ROLE sympowork_app LOGIN NOSUPERUSER NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);

  for (const entry of journal.entries) {
    const filePath = resolve(process.cwd(), `drizzle/${entry.tag}.sql`);
    const sqlText = readFileSync(filePath, "utf8");
    const statements = sqlText
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await pg.exec(stmt);
    }
  }

  await pg.exec(`
    GRANT USAGE ON SCHEMA public TO sympowork_app;
    GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO sympowork_app;
    GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO sympowork_app;
  `);
}

function futureDateStr(daysAhead = 10) {
  return new Date(Date.now() + daysAhead * 86_400_000).toISOString().slice(0, 10);
}

describe("Employee Visibility, Permission Matrix & Dedicated Offboarding/Suspension Login (PGlite + RLS)", () => {
  const org1Id = "11111111-1111-4111-8111-111111111101";
  const org2Id = "22222222-2222-4222-8222-222222222202";

  const tokens = {
    owner: "vis-tok-owner",
    hrAdmin1: "vis-tok-hr1",
    hrAdmin2: "vis-tok-hr2",
    hrExec: "vis-tok-hrexec",
    finance: "vis-tok-finance",
    manager: "vis-tok-manager",
    recruiter: "vis-tok-recruiter",
    staff1: "vis-tok-staff1",
    staff2: "vis-tok-staff2",
    org2Owner: "vis-tok-org2-owner",
  };

  let ownerEmpId = "";
  let hrAdmin1EmpId = "";
  let hrAdmin2EmpId = "";
  let invitedHrAdminEmpId = "";
  let hrExecEmpId = "";
  let financeEmpId = "";
  let managerEmpId = "";
  let recruiterEmpId = "";
  let staff1EmpId = "";
  let staff2EmpId = "";
  let org2EmpId = "";
  let staff1UserId = "";
  let staff2UserId = "";

  beforeAll(async () => {
    const pg = new PGlite();
    await pg.waitReady;
    await runMigrations(pg);
    const pgDb = drizzle(pg, { schema });
    state.pg = pg;
    state.pgDb = pgDb;

    const permIdByKey = new Map<string, string>();
    for (const key of ALL_PERMISSION_KEYS) {
      const [permRow] = await pgDb
        .insert(schema.permissions)
        .values({ key, description: key })
        .onConflictDoNothing()
        .returning({ id: schema.permissions.id, key: schema.permissions.key });
      if (permRow) permIdByKey.set(permRow.key, permRow.id);
    }

    await pgDb.insert(schema.organizations).values([
      {
        id: org1Id,
        name: "Acme Enterprise",
        legalName: "Acme Enterprise Pvt Ltd",
        slug: "acme-enterprise",
        timezone: "Asia/Kolkata",
        status: "active",
      },
      {
        id: org2Id,
        name: "Beta Global",
        legalName: "Beta Global Pvt Ltd",
        slug: "beta-global",
        timezone: "UTC",
        status: "active",
      },
    ]);

    const roleIds = {
      owner: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
      hrAdmin: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
      hrExec: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3",
      finance: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb4",
      manager: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb5",
      recruiter: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb6",
      employee: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb7",
      org2Owner: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb8",
    };

    await pgDb.insert(schema.roles).values([
      { id: roleIds.owner, organizationId: org1Id, key: "ORGANIZATION_OWNER", name: "Organization Owner", isSystem: true },
      { id: roleIds.hrAdmin, organizationId: org1Id, key: "HR_ADMIN", name: "HR Admin", isSystem: true },
      { id: roleIds.hrExec, organizationId: org1Id, key: "HR_EXECUTIVE", name: "HR Executive", isSystem: true },
      { id: roleIds.finance, organizationId: org1Id, key: "FINANCE_ADMIN", name: "Finance Admin", isSystem: true },
      { id: roleIds.manager, organizationId: org1Id, key: "MANAGER", name: "Manager", isSystem: true },
      { id: roleIds.recruiter, organizationId: org1Id, key: "RECRUITER", name: "Recruiter", isSystem: true },
      { id: roleIds.employee, organizationId: org1Id, key: "EMPLOYEE", name: "Employee", isSystem: true },
      { id: roleIds.org2Owner, organizationId: org2Id, key: "ORGANIZATION_OWNER", name: "Organization Owner", isSystem: true },
    ]);

    const seedRolePerms = async (roleId: string, keys: readonly string[]) => {
      const rows = keys
        .map((k) => {
          const permissionId = permIdByKey.get(k);
          return permissionId ? { roleId, permissionId } : null;
        })
        .filter((r): r is { roleId: string; permissionId: string } => Boolean(r));
      if (rows.length > 0) await pgDb.insert(schema.rolePermissions).values(rows).onConflictDoNothing();
    };
    await seedRolePerms(roleIds.owner, ALL_PERMISSION_KEYS);
    await seedRolePerms(roleIds.org2Owner, ALL_PERMISSION_KEYS);
    await seedRolePerms(roleIds.hrAdmin, ROLE_PERMISSIONS.HR_ADMIN);
    await seedRolePerms(roleIds.hrExec, ROLE_PERMISSIONS.HR_EXECUTIVE);
    await seedRolePerms(roleIds.finance, ROLE_PERMISSIONS.FINANCE_ADMIN);
    await seedRolePerms(roleIds.manager, ROLE_PERMISSIONS.MANAGER);
    await seedRolePerms(roleIds.recruiter, ROLE_PERMISSIONS.RECRUITER);
    await seedRolePerms(roleIds.employee, ROLE_PERMISSIONS.EMPLOYEE);

    const passwordHash = await hashPassword("SuperSecurePassword123");
    const verifiedAt = new Date();
    const makeUser = async (email: string, fullName: string) => {
      const [u] = await pgDb
        .insert(schema.users)
        .values({ email, fullName, passwordHash, platformRole: "NONE", status: "active", emailVerifiedAt: verifiedAt })
        .returning();
      return u;
    };

    const uOwner = await makeUser("owner@acme.test", "Olivia Owner");
    const uHr1 = await makeUser("hr1@acme.test", "Hannah Admin One");
    const uHr2 = await makeUser("hr2@acme.test", "Harry Admin Two");
    const uHrExec = await makeUser("exec@acme.test", "Evan Executive");
    const uFinance = await makeUser("finance@acme.test", "Fiona Finance");
    const uManager = await makeUser("manager@acme.test", "Marcus Manager");
    const uRecruiter = await makeUser("recruiter@acme.test", "Rita Recruiter");
    const uStaff1 = await makeUser("staff1@acme.test", "Sam StaffOne");
    const uStaff2 = await makeUser("staff2@acme.test", "Sara StaffTwo");
    const uOrg2Owner = await makeUser("owner@beta.test", "Beta Owner");

    staff1UserId = uStaff1.id;
    staff2UserId = uStaff2.id;

    await pgDb.insert(schema.memberships).values([
      { organizationId: org1Id, userId: uOwner.id, roleId: roleIds.owner, status: "active" },
      { organizationId: org1Id, userId: uHr1.id, roleId: roleIds.hrAdmin, status: "active" },
      { organizationId: org1Id, userId: uHr2.id, roleId: roleIds.hrAdmin, status: "active" },
      { organizationId: org1Id, userId: uHrExec.id, roleId: roleIds.hrExec, status: "active" },
      { organizationId: org1Id, userId: uFinance.id, roleId: roleIds.finance, status: "active" },
      { organizationId: org1Id, userId: uManager.id, roleId: roleIds.manager, status: "active" },
      { organizationId: org1Id, userId: uRecruiter.id, roleId: roleIds.recruiter, status: "active" },
      { organizationId: org1Id, userId: uStaff1.id, roleId: roleIds.employee, status: "active" },
      { organizationId: org1Id, userId: uStaff2.id, roleId: roleIds.employee, status: "active" },
      { organizationId: org2Id, userId: uOrg2Owner.id, roleId: roleIds.org2Owner, status: "active" },
    ]);

    const makeEmp = async (opts: {
      orgId?: string;
      userId: string | null;
      code: string;
      first: string;
      last: string;
      email: string;
      status?: "active" | "invited" | "probation";
    }) => {
      const [emp] = await pgDb
        .insert(schema.employees)
        .values({
          organizationId: opts.orgId ?? org1Id,
          userId: opts.userId,
          employeeId: opts.code,
          firstName: opts.first,
          lastName: opts.last,
          displayName: `${opts.first} ${opts.last}`,
          workEmail: opts.email,
          status: opts.status ?? "active",
        })
        .returning();
      return emp;
    };

    const eOwner = await makeEmp({ userId: uOwner.id, code: "EMP-001", first: "Olivia", last: "Owner", email: uOwner.email });
    const eHr1 = await makeEmp({ userId: uHr1.id, code: "EMP-002", first: "Hannah", last: "Admin One", email: uHr1.email });
    const eHr2 = await makeEmp({ userId: uHr2.id, code: "EMP-003", first: "Harry", last: "Admin Two", email: uHr2.email });
    const eHrInvited = await makeEmp({
      userId: null,
      code: "EMP-004",
      first: "Ivy",
      last: "InvitedHrAdmin",
      email: "ivy.hradmin@acme.test",
      status: "invited",
    });
    const eHrExec = await makeEmp({ userId: uHrExec.id, code: "EMP-005", first: "Evan", last: "Executive", email: uHrExec.email });
    const eFinance = await makeEmp({ userId: uFinance.id, code: "EMP-006", first: "Fiona", last: "Finance", email: uFinance.email });
    const eManager = await makeEmp({ userId: uManager.id, code: "EMP-007", first: "Marcus", last: "Manager", email: uManager.email });
    const eRecruiter = await makeEmp({ userId: uRecruiter.id, code: "EMP-008", first: "Rita", last: "Recruiter", email: uRecruiter.email });
    const eStaff1 = await makeEmp({ userId: uStaff1.id, code: "EMP-009", first: "Sam", last: "StaffOne", email: uStaff1.email });
    const eStaff2 = await makeEmp({ userId: uStaff2.id, code: "EMP-010", first: "Sara", last: "StaffTwo", email: uStaff2.email, status: "probation" });
    const eOrg2 = await makeEmp({ orgId: org2Id, userId: uOrg2Owner.id, code: "BETA-001", first: "Beta", last: "Owner", email: uOrg2Owner.email });

    ownerEmpId = eOwner.id;
    hrAdmin1EmpId = eHr1.id;
    hrAdmin2EmpId = eHr2.id;
    invitedHrAdminEmpId = eHrInvited.id;
    hrExecEmpId = eHrExec.id;
    financeEmpId = eFinance.id;
    managerEmpId = eManager.id;
    recruiterEmpId = eRecruiter.id;
    staff1EmpId = eStaff1.id;
    staff2EmpId = eStaff2.id;
    org2EmpId = eOrg2.id;

    // Seed pending invitation + joining history for the unlinked HR_ADMIN
    await pgDb.insert(schema.invitations).values({
      organizationId: org1Id,
      employeeId: eHrInvited.id,
      invitationType: "employee",
      invitedEmail: "ivy.hradmin@acme.test",
      intendedRole: "HR_ADMIN",
      tokenHash: hashToken("inv-hr-invited"),
      status: "pending",
      expiresAt: new Date(Date.now() + 7 * 86_400_000),
    });
    await pgDb.insert(schema.employeeHistory).values({
      organizationId: org1Id,
      employeeId: eHrInvited.id,
      actorUserId: uOwner.id,
      eventType: "joining",
      newValue: JSON.stringify({ status: "invited", employeeId: "EMP-004", targetRole: "HR_ADMIN" }),
    });

    await pgDb.insert(schema.notifications).values({
      organizationId: org1Id,
      recipientUserId: uStaff1.id,
      category: "system",
      type: "announcement",
      title: "Policy Update",
      message: "Read-only notification check",
      idempotencyKey: `seed:policy:${uStaff1.id}`,
    });

    const expiresAt = new Date(Date.now() + 86_400_000);
    await pgDb.insert(schema.sessions).values([
      { userId: uOwner.id, tokenHash: hashToken(tokens.owner), expiresAt },
      { userId: uHr1.id, tokenHash: hashToken(tokens.hrAdmin1), expiresAt },
      { userId: uHr2.id, tokenHash: hashToken(tokens.hrAdmin2), expiresAt },
      { userId: uHrExec.id, tokenHash: hashToken(tokens.hrExec), expiresAt },
      { userId: uFinance.id, tokenHash: hashToken(tokens.finance), expiresAt },
      { userId: uManager.id, tokenHash: hashToken(tokens.manager), expiresAt },
      { userId: uRecruiter.id, tokenHash: hashToken(tokens.recruiter), expiresAt },
      { userId: uStaff1.id, tokenHash: hashToken(tokens.staff1), expiresAt },
      { userId: uStaff2.id, tokenHash: hashToken(tokens.staff2), expiresAt },
      { userId: uOrg2Owner.id, tokenHash: hashToken(tokens.org2Owner), expiresAt },
    ]);

    await pg.exec("SET ROLE sympowork_app");
  }, 60_000);

  afterAll(async () => {
    await state.pg?.close();
  }, 30_000);

  it("enforces finalized People visibility rules for Organization Owner, HR_ADMIN, and other roles across list, search, filters, pagination, and counts", async () => {
    // 1. ORGANIZATION_OWNER sees all 9 other Acme employees (including HR_ADMINs, invited HR_ADMIN, HR_EXEC, Finance, Manager, Recruiter, Staff) and NOT self
    switchSession(tokens.owner);
    const ownerRes = await listEmployeesRoute(new Request("http://localhost:4173/api/app/employees?pageSize=25"));
    expect(ownerRes.status).toBe(200);
    const ownerBody = (await ownerRes.json()) as { rows: Array<{ id: string }>; total: number };
    const ownerIds = ownerBody.rows.map((r) => r.id);
    expect(ownerBody.total).toBe(9);
    expect(ownerIds).not.toContain(ownerEmpId);
    expect(ownerIds).toContain(hrAdmin1EmpId);
    expect(ownerIds).toContain(hrAdmin2EmpId);
    expect(ownerIds).toContain(invitedHrAdminEmpId);
    expect(ownerIds).toContain(hrExecEmpId);
    expect(ownerIds).toContain(financeEmpId);
    expect(ownerIds).toContain(managerEmpId);
    expect(ownerIds).toContain(staff1EmpId);
    expect(ownerIds).not.toContain(org2EmpId);

    // Owner dashboard workforceCount matches visible directory count (9)
    const ownerCtx = await resolveContext(tokens.owner);
    const ownerDash = (await loadDashboard({ locals: { context: Promise.resolve(ownerCtx) } } as never)) as {
      initialMetrics: { workforceCount: number };
    };
    expect(ownerDash.initialMetrics.workforceCount).toBe(9);

    // 2. HR_ADMIN sees only eligible non-Owner, non-HR_ADMIN, non-self employees (6 total: hrExec, finance, manager, recruiter, staff1, staff2)
    switchSession(tokens.hrAdmin1);
    const hrRes = await listEmployeesRoute(new Request("http://localhost:4173/api/app/employees?pageSize=25"));
    expect(hrRes.status).toBe(200);
    const hrBody = (await hrRes.json()) as { rows: Array<{ id: string }>; total: number };
    const hrIds = hrBody.rows.map((r) => r.id);
    expect(hrBody.total).toBe(6);
    expect(hrIds).not.toContain(ownerEmpId);
    expect(hrIds).not.toContain(hrAdmin1EmpId);
    expect(hrIds).not.toContain(hrAdmin2EmpId);
    expect(hrIds).not.toContain(invitedHrAdminEmpId);
    expect(hrIds).toEqual(
      expect.arrayContaining([hrExecEmpId, financeEmpId, managerEmpId, recruiterEmpId, staff1EmpId, staff2EmpId])
    );

    // HR_ADMIN dashboard workforceCount also matches visible count (6)
    const hrCtx = await resolveContext(tokens.hrAdmin1);
    const hrDash = (await loadDashboard({ locals: { context: Promise.resolve(hrCtx) } } as never)) as {
      initialMetrics: { workforceCount: number };
    };
    expect(hrDash.initialMetrics.workforceCount).toBe(6);

    // Search & filter bypass checks as HR_ADMIN: searching for Owner or HR Admin returns 0
    for (const q of ["Olivia", "Owner", "Hannah", "Harry", "Ivy", "HR Admin"]) {
      const searchRes = await listEmployeesRoute(
        new Request(`http://localhost:4173/api/app/employees?search=${encodeURIComponent(q)}`)
      );
      const searchBody = (await searchRes.json()) as { rows: unknown[]; total: number };
      expect(searchBody.total).toBe(0);
      expect(searchBody.rows).toHaveLength(0);
    }

    // Status filter bypass check: status=invited excludes invited HR_ADMIN
    const invitedRes = await listEmployeesRoute(
      new Request("http://localhost:4173/api/app/employees?status=invited")
    );
    const invitedBody = (await invitedRes.json()) as { rows: Array<{ id: string }>; total: number };
    expect(invitedBody.total).toBe(0);
    expect(invitedBody.rows).toHaveLength(0);

    // Pagination check: pageSize=2 across 6 visible rows yields 3 pages of 2 without hidden records
    const page1 = (await (
      await listEmployeesRoute(new Request("http://localhost:4173/api/app/employees?page=1&pageSize=2"))
    ).json()) as { rows: Array<{ id: string }>; total: number };
    const page2 = (await (
      await listEmployeesRoute(new Request("http://localhost:4173/api/app/employees?page=2&pageSize=2"))
    ).json()) as { rows: Array<{ id: string }>; total: number };
    const page3 = (await (
      await listEmployeesRoute(new Request("http://localhost:4173/api/app/employees?page=3&pageSize=2"))
    ).json()) as { rows: Array<{ id: string }>; total: number };
    expect(page1.total).toBe(6);
    expect(page2.total).toBe(6);
    expect(page3.total).toBe(6);
    const pagedIds = [...page1.rows, ...page2.rows, ...page3.rows].map((r) => r.id);
    expect(new Set(pagedIds).size).toBe(6);
    expect(pagedIds).not.toContain(ownerEmpId);
    expect(pagedIds).not.toContain(hrAdmin1EmpId);
    expect(pagedIds).not.toContain(hrAdmin2EmpId);

    // 3. HR_EXECUTIVE and MANAGER cannot see Owner, HR_ADMINs, or self
    for (const [tok, selfId] of [
      [tokens.hrExec, hrExecEmpId],
      [tokens.manager, managerEmpId],
    ] as const) {
      switchSession(tok);
      const res = await listEmployeesRoute(new Request("http://localhost:4173/api/app/employees?pageSize=25"));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { rows: Array<{ id: string }>; total: number };
      const ids = body.rows.map((r) => r.id);
      expect(body.total).toBe(5);
      expect(ids).not.toContain(ownerEmpId);
      expect(ids).not.toContain(hrAdmin1EmpId);
      expect(ids).not.toContain(hrAdmin2EmpId);
      expect(ids).not.toContain(invitedHrAdminEmpId);
      expect(ids).not.toContain(selfId);
    }

    // 4. FINANCE_ADMIN & EMPLOYEE are forbidden from /api/app/employees, and /api/app/directory hides Owner, HR_ADMINs, and self
    for (const [tok, selfId] of [
      [tokens.finance, financeEmpId],
      [tokens.staff1, staff1EmpId],
    ] as const) {
      switchSession(tok);
      const empListRes = await listEmployeesRoute(new Request("http://localhost:4173/api/app/employees"));
      expect(empListRes.status).toBe(403);

      const dirRes = await getDirectoryRoute(new Request("http://localhost:4173/api/app/directory"));
      expect(dirRes.status).toBe(200);
      const dirBody = (await dirRes.json()) as { employees: Array<{ id: string }> };
      const dirIds = dirBody.employees.map((e) => e.id);
      expect(dirIds).not.toContain(ownerEmpId);
      expect(dirIds).not.toContain(hrAdmin1EmpId);
      expect(dirIds).not.toContain(hrAdmin2EmpId);
      expect(dirIds).not.toContain(selfId);
    }

    // 5. ATS employee-options selector and employee reports/exports respect visibility rules
    switchSession(tokens.recruiter);
    const atsOptRes = await getAtsEmployeeOptionsRoute();
    expect(atsOptRes.status).toBe(200);
    const atsOptBody = (await atsOptRes.json()) as { employees: Array<{ id: string }> };
    const atsIds = atsOptBody.employees.map((e) => e.id);
    expect(atsIds).not.toContain(ownerEmpId);
    expect(atsIds).not.toContain(hrAdmin1EmpId);
    expect(atsIds).not.toContain(hrAdmin2EmpId);
    expect(atsIds).not.toContain(recruiterEmpId);
    expect(atsIds).toContain(staff1EmpId);

    switchSession(tokens.owner);
    const ownerRepRes = await getReportsRoute(new Request("http://localhost:4173/api/app/reports?kind=employee"));
    expect(ownerRepRes.status).toBe(200);
    const ownerRepBody = (await ownerRepRes.json()) as { data: { metrics: { total: number } } };
    expect(ownerRepBody.data.metrics.total).toBe(9);

    const ownerSelfRepProbe = await postReportsRoute(
      new Request("http://localhost:4173/api/app/reports", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "employee", export: true, filters: { employeeId: ownerEmpId } }),
      })
    );
    expect(ownerSelfRepProbe.status).toBe(200);
    const csvText = await ownerSelfRepProbe.text();
    expect(csvText).toContain("employee,total,0");
  }, 30_000);

  it("blocks direct employee detail API and SSR page URLs for hidden/unauthorized employees and cross-tenant targets", async () => {
    // HR_ADMIN blocked from Owner, other HR_ADMIN (linked & invited), and self via API
    switchSession(tokens.hrAdmin1);
    for (const forbiddenId of [ownerEmpId, hrAdmin2EmpId, invitedHrAdminEmpId, hrAdmin1EmpId]) {
      const apiRes = await getEmployeeRoute(new Request(`http://localhost:4173/api/app/employees/${forbiddenId}`), {
        params: { employeeId: forbiddenId },
      });
      expect(apiRes.status).toBe(403);
    }

    // HR_ADMIN blocked from Owner & other HR_ADMIN via SSR detail page load
    const hrCtx = await resolveContext(tokens.hrAdmin1);
    for (const forbiddenId of [ownerEmpId, hrAdmin2EmpId, invitedHrAdminEmpId]) {
      await expect(
        loadEmployeeProfile({
          locals: { context: Promise.resolve(hrCtx) },
          params: { employeeId: forbiddenId },
        } as never)
      ).rejects.toMatchObject({ status: 403 });
    }
    // HR_ADMIN redirected from self detail URL
    await expect(
      loadEmployeeProfile({
        locals: { context: Promise.resolve(hrCtx) },
        params: { employeeId: hrAdmin1EmpId },
      } as never)
    ).rejects.toMatchObject({ status: 303 });

    // HR_ADMIN cannot PATCH another HR_ADMIN either
    const hrPatchOtherHr = await patchEmployeeRoute(
      new Request(`http://localhost:4173/api/app/employees/${hrAdmin2EmpId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone: "9999999999" }),
      }),
      { params: { employeeId: hrAdmin2EmpId } }
    );
    expect(hrPatchOtherHr.status).toBe(403);

    // HR_ADMIN CAN view eligible regular staff detail
    const allowedDetail = await getEmployeeRoute(
      new Request(`http://localhost:4173/api/app/employees/${staff1EmpId}`),
      { params: { employeeId: staff1EmpId } }
    );
    expect(allowedDetail.status).toBe(200);

    // Cross-tenant detail request returns 404
    const crossTenantDetail = await getEmployeeRoute(
      new Request(`http://localhost:4173/api/app/employees/${org2EmpId}`),
      { params: { employeeId: org2EmpId } }
    );
    expect(crossTenantDetail.status).toBe(404);
  }, 30_000);

  it("enforces complete employee account-management permission matrix (HR_ADMIN cannot target HR_ADMIN; Owner can)", async () => {
    // HR_ADMIN cannot suspend or offboard linked HR_ADMIN or invited HR_ADMIN or Owner or self
    switchSession(tokens.hrAdmin1);
    for (const targetId of [hrAdmin2EmpId, invitedHrAdminEmpId, ownerEmpId, hrAdmin1EmpId]) {
      const suspRes = await postSuspend(
        new Request(`http://localhost:4173/api/app/employees/${targetId}/suspend`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Unauthorized target", reactivationDate: futureDateStr(5) }),
        }),
        { params: { employeeId: targetId } }
      );
      expect(suspRes.status).toBe(403);

      const offRes = await postOffboard({
        params: { employeeId: targetId },
        request: new Request(`http://localhost:4173/api/app/employees/${targetId}/offboard`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Unauthorized target" }),
        }),
      } as never);
      expect(offRes.status).toBe(403);
    }

    // HR_EXECUTIVE, FINANCE_ADMIN, MANAGER cannot suspend/offboard staff
    for (const tok of [tokens.hrExec, tokens.finance, tokens.manager]) {
      switchSession(tok);
      const suspRes = await postSuspend(
        new Request(`http://localhost:4173/api/app/employees/${staff1EmpId}/suspend`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Not allowed", reactivationDate: futureDateStr(5) }),
        }),
        { params: { employeeId: staff1EmpId } }
      );
      expect(suspRes.status).toBe(403);

      const offRes = await postOffboard({
        params: { employeeId: staff1EmpId },
        request: new Request(`http://localhost:4173/api/app/employees/${staff1EmpId}/offboard`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "Not allowed" }),
        }),
      } as never);
      expect(offRes.status).toBe(403);
    }

    // ORGANIZATION_OWNER CAN suspend HR_ADMIN #2; HR_ADMIN #1 CANNOT reactivate HR_ADMIN #2; Owner CAN reactivate
    switchSession(tokens.owner);
    const ownerSuspHr2 = await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${hrAdmin2EmpId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Owner compliance hold", reactivationDate: futureDateStr(7) }),
      }),
      { params: { employeeId: hrAdmin2EmpId } }
    );
    expect(ownerSuspHr2.status).toBe(200);

    switchSession(tokens.hrAdmin1);
    const hr1ReactHr2 = await postReactivate(
      new Request(`http://localhost:4173/api/app/employees/${hrAdmin2EmpId}/reactivate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "HR1 cannot reactivate HR2" }),
      }),
      { params: { employeeId: hrAdmin2EmpId } }
    );
    expect(hr1ReactHr2.status).toBe(403);

    switchSession(tokens.owner);
    const ownerReactHr2 = await postReactivate(
      new Request(`http://localhost:4173/api/app/employees/${hrAdmin2EmpId}/reactivate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Cleared by Owner" }),
      }),
      { params: { employeeId: hrAdmin2EmpId } }
    );
    expect(ownerReactHr2.status).toBe(200);
  }, 30_000);

  it("delivers dedicated Account Suspended & Account Offboarded experiences with auth safety, read-only enforcement, and auto-reactivation", async () => {
    // 1. Unauthenticated access to /account/offboarded and /account/suspended redirects to /login without revealing org names
    for (const path of ["/account/offboarded", "/account/suspended", "/app"]) {
      await expect(
        hooksHandle({
          event: {
            url: new URL(`http://localhost:4173${path}`),
            request: new Request(`http://localhost:4173${path}`),
            cookies: { get: () => undefined, set: () => {}, delete: () => {} },
            locals: { requestCache: createRequestCacheStore() },
            setHeaders: () => {},
          } as never,
          resolve: async () => new Response("ok"),
        })
      ).rejects.toMatchObject({ status: 303, location: "/login" });
    }

    // 2. Suspend Staff1 and test suspended login + /account/suspended + read-only /app + notifications + logout
    switchSession(tokens.hrAdmin1);
    const suspRes = await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${staff1EmpId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Security policy check", reactivationDate: futureDateStr(5) }),
      }),
      { params: { employeeId: staff1EmpId } }
    );
    expect(suspRes.status).toBe(200);

    // Suspended user can still authenticate with valid password
    const authRes = await authenticate({ email: "staff1@acme.test", password: "SuperSecurePassword123" });
    expect(authRes.user.id).toBe(staff1UserId);
    const staff1FreshToken = authRes.token;

    // Suspended user keeps read-only access to /app and /account/suspended
    switchSession(staff1FreshToken);
    const suspCtx = await resolveContext(staff1FreshToken);
    expect(suspCtx?.membership?.status).toBe("suspended");
    expect(suspCtx?.organization?.name).toBe("Acme Enterprise");

    const suspPageData = (await loadSuspendedPage({
      locals: { context: Promise.resolve(suspCtx) },
    } as never)) as {
      organizationName: string;
      suspension: { reason: string; scheduledReactivationDate: string } | null;
    };
    expect(suspPageData.organizationName).toBe("Acme Enterprise");
    expect(suspPageData.suspension?.reason).toBe("Security policy check");

    // Suspended user can read notifications, but mutations are blocked
    const notifRes = await getNotifications(new Request("http://localhost:4173/api/app/notifications"));
    expect(notifRes.status).toBe(200);

    const hookWriteDenied = await hooksHandle({
      event: {
        url: new URL("http://localhost:4173/api/app/leave"),
        request: new Request("http://localhost:4173/api/app/leave", { method: "POST" }),
        cookies: { get: (n: string) => (n === "symphowork_session" ? staff1FreshToken : undefined) },
        locals: { requestCache: createRequestCacheStore() },
        setHeaders: () => {},
      } as never,
      resolve: async () => new Response("ok"),
    });
    expect(hookWriteDenied.status).toBe(403);

    // Backdate Staff1 suspension to past -> resolveContext auto-reactivates and /account/suspended redirects to /app
    await state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.is_platform_owner', 'true', true)`);
      await tx
        .update(schema.employeeSuspensions)
        .set({ scheduledReactivationAt: new Date(Date.now() - 60_000) })
        .where(
          and(
            eq(schema.employeeSuspensions.organizationId, org1Id),
            eq(schema.employeeSuspensions.employeeId, staff1EmpId),
            eq(schema.employeeSuspensions.status, "active")
          )
        );
    });
    const reactivatedCtx = await resolveContext(staff1FreshToken);
    expect(reactivatedCtx?.membership?.status).toBe("active");
    await expect(
      loadSuspendedPage({ locals: { context: Promise.resolve(reactivatedCtx) } } as never)
    ).rejects.toMatchObject({ status: 303, location: "/app" });

    // 3. Offboard Staff2, then sign in as Staff2 -> /app redirects to /account/offboarded with exact org name, logout works
    switchSession(tokens.hrAdmin1);
    const offRes = await postOffboard({
      params: { employeeId: staff2EmpId },
      request: new Request(`http://localhost:4173/api/app/employees/${staff2EmpId}/offboard`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "End of employment" }),
      }),
    } as never);
    expect(offRes.status).toBe(200);

    // Staff2 authenticates again -> gets session, then /app redirects to /account/offboarded
    const offAuth = await authenticate({ email: "staff2@acme.test", password: "SuperSecurePassword123" });
    expect(offAuth.user.id).toBe(staff2UserId);
    const offToken = offAuth.token;

    await expect(
      hooksHandle({
        event: {
          url: new URL("http://localhost:4173/app"),
          request: new Request("http://localhost:4173/app"),
          cookies: { get: (n: string) => (n === "symphowork_session" ? offToken : undefined) },
          locals: { requestCache: createRequestCacheStore() },
          setHeaders: () => {},
        } as never,
        resolve: async () => new Response("ok"),
      })
    ).rejects.toMatchObject({ status: 303, location: "/account/offboarded" });

    // API access for offboarded user is blocked with 403 ACCOUNT_OFFBOARDED
    const apiBlockedRes = await hooksHandle({
      event: {
        url: new URL("http://localhost:4173/api/app/employees"),
        request: new Request("http://localhost:4173/api/app/employees"),
        cookies: { get: (n: string) => (n === "symphowork_session" ? offToken : undefined) },
        locals: { requestCache: createRequestCacheStore() },
        setHeaders: () => {},
      } as never,
      resolve: async () => new Response("ok"),
    });
    expect(apiBlockedRes.status).toBe(403);
    const apiBlockedJson = (await apiBlockedRes.json()) as { error: { code: string } };
    expect(apiBlockedJson.error.code).toBe("ACCOUNT_OFFBOARDED");

    // /account/offboarded renders with trusted organization name "Acme Enterprise"
    let renderedAccountStatus: unknown = null;
    const offStatusRes = await hooksHandle({
      event: {
        url: new URL("http://localhost:4173/account/offboarded"),
        request: new Request("http://localhost:4173/account/offboarded"),
        cookies: { get: (n: string) => (n === "symphowork_session" ? offToken : undefined) },
        locals: { requestCache: createRequestCacheStore() },
        setHeaders: () => {},
      } as never,
      resolve: async (ev) => {
        renderedAccountStatus = ev.locals.accountStatus;
        return new Response("ok");
      },
    });
    expect(offStatusRes.status).toBe(200);
    const offPageData = (await loadOffboardedPage({
      locals: { accountStatus: renderedAccountStatus },
      cookies: { get: (n: string) => (n === "symphowork_session" ? offToken : undefined) },
    } as never)) as { organizationName: string; user: { email: string } };
    expect(offPageData.organizationName).toBe("Acme Enterprise");
    expect(offPageData.user.email).toBe("staff2@acme.test");

    // Logout works for offboarded user and subsequent request redirects to /login
    switchSession(offToken, "http://localhost:4173/api/auth/logout");
    const logoutRes = await postLogout();
    expect(logoutRes.status).toBe(200);

    await expect(
      hooksHandle({
        event: {
          url: new URL("http://localhost:4173/account/offboarded"),
          request: new Request("http://localhost:4173/account/offboarded"),
          cookies: { get: (n: string) => (n === "symphowork_session" ? offToken : undefined) },
          locals: { requestCache: createRequestCacheStore() },
          setHeaders: () => {},
        } as never,
        resolve: async () => new Response("ok"),
      })
    ).rejects.toMatchObject({ status: 303, location: "/login" });

    // 4. Independent disabled user security restriction blocks login and reveals nothing
    await state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.is_platform_owner', 'true', true)`);
      await tx.update(schema.users).set({ status: "disabled" }).where(eq(schema.users.id, staff1UserId));
    });
    await expect(
      authenticate({ email: "staff1@acme.test", password: "SuperSecurePassword123" })
    ).rejects.toMatchObject({ status: 401 });

    // Owner-only audit remains restricted to Organization Owner
    switchSession(tokens.hrAdmin1);
    const hrAuditRes = await getOwnerAudit(new Request("http://localhost:4173/api/app/employees/audit"));
    expect(hrAuditRes.status).toBe(403);

    switchSession(tokens.owner);
    const ownerAuditRes = await getOwnerAudit(new Request("http://localhost:4173/api/app/employees/audit"));
    expect(ownerAuditRes.status).toBe(200);
  }, 30_000);
});
