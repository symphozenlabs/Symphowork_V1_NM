import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { drizzle } from "drizzle-orm/pglite";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";

const testState = vi.hoisted(() => ({
  pg: null as PGlite | null,
  db: null as ReturnType<typeof drizzle<typeof schema>> | null,
  currentUser: null as { id: string; email: string; fullName: string; platformRole: string; mustChangePassword: boolean; status: string } | null,
  cookies: {} as object,
}));

vi.mock("$app/server", () => ({
  getRequestEvent: () => ({ cookies: testState.cookies }),
}));

vi.mock("@/lib/server/request-cache", () => ({
  memoizeRequest: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  getRequestCacheStore: () => undefined,
}));

vi.mock("@/modules/identity/auth", () => ({
  requireSession: vi.fn(async () => {
    if (!testState.currentUser) throw new Error("Unauthenticated");
    return testState.currentUser;
  }),
  getSessionUser: vi.fn(async () => testState.currentUser),
}));

vi.mock("@/db/client", () => {
  const getDb = () => {
    if (!testState.db) throw new Error("Test DB not initialized");
    return testState.db;
  };
  const dbProxy = new Proxy({} as ReturnType<typeof drizzle<typeof schema>>, {
    get(_t, prop) {
      const inst = getDb();
      const val = Reflect.get(inst, prop, inst);
      return typeof val === "function" ? val.bind(inst) : val;
    },
  });
  return {
    db: dbProxy,
    sql: {},
    DatabaseConfigurationError: class extends Error {},
    isDatabaseConfigured: () => true,
    withTenantTransaction: async <T>(organizationId: string, cb: (tx: unknown) => Promise<T>) => {
      return getDb().transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.current_organization_id', ${organizationId}, true)`);
        await tx.execute(sql`select set_config('app.current_user_id', '', true)`);
        return cb(tx);
      });
    },
    withTenantUserTransaction: async <T>(organizationId: string, userId: string, cb: (tx: unknown) => Promise<T>) => {
      return getDb().transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.current_organization_id', ${organizationId}, true)`);
        await tx.execute(sql`select set_config('app.current_user_id', ${userId}, true)`);
        return cb(tx);
      });
    },
    withUserTransaction: async <T>(userId: string, cb: (tx: unknown) => Promise<T>) => {
      return getDb().transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.current_user_id', ${userId}, true)`);
        return cb(tx);
      });
    },
    withPlatformTransaction: async <T>(cb: (tx: unknown) => Promise<T>) => {
      return getDb().transaction(async (tx) => {
        await tx.execute(sql`select set_config('app.is_platform_owner', 'true', true)`);
        return cb(tx);
      });
    },
  };
});

import { GET as getPayrollConfig, POST as postPayrollConfig } from "@/lib/server/api/app/payroll/config/route";
import { GET as getEmployeeOptions } from "@/lib/server/api/app/payroll/employee-options/route";
import { GET as getProfiles, POST as postProfile } from "@/lib/server/api/app/payroll/profiles/route";
import { GET as getSalaryAssignments, POST as postSalaryAssignment } from "@/lib/server/api/app/payroll/salary-assignments/route";
import { GET as getPeriods, POST as postPeriod } from "@/lib/server/api/app/payroll/periods/route";
import { GET as getRuns, POST as postRun } from "@/lib/server/api/app/payroll/runs/route";
import { GET as getRunDetail } from "@/lib/server/api/app/payroll/runs/[runId]/route";
import { POST as finalizeRun } from "@/lib/server/api/app/payroll/runs/[runId]/finalize/route";
import { POST as retiredRunPay } from "@/lib/server/api/app/payroll/runs/[runId]/pay/route";
import { POST as payEmployee } from "@/lib/server/api/app/payroll/runs/[runId]/employees/[employeeId]/pay/route";
import { GET as getAdminPayslip } from "@/lib/server/api/app/payroll/runs/[runId]/employees/[employeeId]/payslip/route";
import { GET as getStaffPayslips } from "@/lib/server/api/app/payroll/payslips/route";
import { GET as getApprovals } from "@/lib/server/api/app/approvals/route";
import { GET as getApprovalDetail, POST as actApproval } from "@/lib/server/api/app/approvals/[taskId]/route";
import { load as loadPayrollPage } from "@/routes/app/payroll/+page.server";
import { load as loadPayslipsPage } from "@/routes/app/payroll/payslips/+page.server";
import { can as canClientPolicy } from "@/lib/auth/policy";
import { errorResponse } from "@/lib/errors";
import { resolveTenantContext } from "@/modules/tenancy/context";

function jsonReq(url: string, method: string, body?: unknown) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function setActor(user: { id: string; email: string; fullName: string }) {
  testState.cookies = {};
  testState.currentUser = {
    ...user,
    platformRole: "NONE",
    mustChangePassword: false,
    status: "active",
  };
}

describe("Payroll & Payslip End-to-End Integration (PGlite + Migrations 0000..0020 + RLS)", () => {
  const orgA = randomUUID();
  const orgB = randomUUID();

  const users = {
    ownerA: { id: randomUUID(), email: "owner@orga.test", fullName: "Owner A" },
    orgAdminA: { id: randomUUID(), email: "orgadmin@orga.test", fullName: "Org Admin A" },
    hrAdminA: { id: randomUUID(), email: "hradmin@orga.test", fullName: "HR Admin A" },
    financeAdminA: { id: randomUUID(), email: "finance@orga.test", fullName: "Finance Admin A" },
    financeMgrA: { id: randomUUID(), email: "financemgr@orga.test", fullName: "Finance Mgr A" },
    staff1A: { id: randomUUID(), email: "staff1@orga.test", fullName: "Staff One" },
    staff2A: { id: randomUUID(), email: "staff2@orga.test", fullName: "Staff Two" },
    managerA: { id: randomUUID(), email: "manager@orga.test", fullName: "Manager A" },
    ownerB: { id: randomUUID(), email: "owner@orgb.test", fullName: "Owner B" },
    staffB: { id: randomUUID(), email: "staff@orgb.test", fullName: "Staff B" },
  };

  const empIds = {
    ownerA: randomUUID(),
    orgAdminA: randomUUID(),
    hrAdminA: randomUUID(),
    financeAdminA: randomUUID(),
    financeMgrA: randomUUID(),
    staff1A: randomUUID(),
    staff2A: randomUUID(),
    managerA: randomUUID(),
    noJoinDateA: randomUUID(),
    staffB: randomUUID(),
  };

  let createdStructureId = "";
  let createdRunId = "";
  let createdPeriodId = "";

  beforeAll(async () => {
    const pg = new PGlite({ extensions: { pgcrypto } });
    testState.pg = pg;
    await pg.exec(`
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      DO $$ BEGIN CREATE ROLE sympowork_app LOGIN NOSUPERUSER NOBYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    const journal = JSON.parse(fs.readFileSync(path.resolve("drizzle/meta/_journal.json"), "utf8")) as {
      entries: Array<{ tag: string }>;
    };
    for (const entry of journal.entries) {
      const sqlText = fs.readFileSync(path.resolve("drizzle", `${entry.tag}.sql`), "utf8");
      for (const stmt of sqlText.split("--> statement-breakpoint")) {
        const trimmed = stmt.trim();
        if (trimmed) await pg.exec(trimmed);
      }
    }
    await pg.exec(`
      GRANT USAGE ON SCHEMA public TO sympowork_app;
      GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO sympowork_app;
      GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO sympowork_app;
    `);

    const db = drizzle(pg, { schema });
    testState.db = db;

    // Seed organizations, roles, users, memberships, employees, working days, and holidays as bootstrap owner before switching to sympowork_app
    await db.insert(schema.organizations).values([
      { id: orgA, name: "Acme Payroll Org", legalName: "Acme Payroll Pvt Ltd", slug: "acme-payroll", status: "active", employeeIdPrefix: "EMP", employeeIdNext: 100, employeeIdPadding: 4 },
      { id: orgB, name: "Beta Tenant Org", legalName: "Beta Tenant Pvt Ltd", slug: "beta-tenant", status: "active", employeeIdPrefix: "BET", employeeIdNext: 10, employeeIdPadding: 4 },
    ]);

    await db.insert(schema.users).values(
      Object.values(users).map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        passwordHash: "hash",
        status: "active" as const,
        platformRole: "NONE" as const,
      }))
    );

    const roleRowsA = {
      ORGANIZATION_OWNER: randomUUID(),
      ORG_ADMIN: randomUUID(),
      HR_ADMIN: randomUUID(),
      FINANCE_ADMIN: randomUUID(),
      FINANCE_MANAGER: randomUUID(),
      EMPLOYEE: randomUUID(),
      MANAGER: randomUUID(),
    };
    const roleRowsB = {
      ORGANIZATION_OWNER: randomUUID(),
      EMPLOYEE: randomUUID(),
    };

    await db.insert(schema.roles).values([
      ...Object.entries(roleRowsA).map(([key, id]) => ({ id, organizationId: orgA, key, name: key, isSystem: true })),
      ...Object.entries(roleRowsB).map(([key, id]) => ({ id, organizationId: orgB, key, name: key, isSystem: true })),
    ]);

    await db.insert(schema.memberships).values([
      { organizationId: orgA, userId: users.ownerA.id, roleId: roleRowsA.ORGANIZATION_OWNER, status: "active" },
      { organizationId: orgA, userId: users.orgAdminA.id, roleId: roleRowsA.ORG_ADMIN, status: "active" },
      { organizationId: orgA, userId: users.hrAdminA.id, roleId: roleRowsA.HR_ADMIN, status: "active" },
      { organizationId: orgA, userId: users.financeAdminA.id, roleId: roleRowsA.FINANCE_ADMIN, status: "active" },
      { organizationId: orgA, userId: users.financeMgrA.id, roleId: roleRowsA.FINANCE_MANAGER, status: "active" },
      { organizationId: orgA, userId: users.staff1A.id, roleId: roleRowsA.EMPLOYEE, status: "active" },
      { organizationId: orgA, userId: users.staff2A.id, roleId: roleRowsA.EMPLOYEE, status: "active" },
      { organizationId: orgA, userId: users.managerA.id, roleId: roleRowsA.MANAGER, status: "active" },
      { organizationId: orgB, userId: users.ownerB.id, roleId: roleRowsB.ORGANIZATION_OWNER, status: "active" },
      { organizationId: orgB, userId: users.staffB.id, roleId: roleRowsB.EMPLOYEE, status: "active" },
    ]);

    await db.insert(schema.employees).values([
      { id: empIds.ownerA, organizationId: orgA, userId: users.ownerA.id, employeeId: "EMP0001", firstName: "Owner", lastName: "Alpha", displayName: "Owner Alpha", workEmail: "owner@orga.test", phone: "+91-9800000000", joiningDate: "2026-01-01", status: "active" },
      { id: empIds.orgAdminA, organizationId: orgA, userId: users.orgAdminA.id, employeeId: "EMP0002", firstName: "Org", lastName: "Admin", displayName: "Org Admin A", workEmail: "orgadmin@orga.test", phone: "+91-9800000001", joiningDate: "2026-01-10", status: "active" },
      { id: empIds.hrAdminA, organizationId: orgA, userId: users.hrAdminA.id, employeeId: "EMP0003", firstName: "HR", lastName: "Admin", displayName: "HR Admin A", workEmail: "hradmin@orga.test", phone: "+91-9800000002", joiningDate: "2026-02-01", status: "active" },
      { id: empIds.financeAdminA, organizationId: orgA, userId: users.financeAdminA.id, employeeId: "EMP0004", firstName: "Finance", lastName: "Admin", displayName: "Finance Admin A", workEmail: "finance@orga.test", phone: "+91-9800000003", joiningDate: "2026-02-01", status: "active" },
      { id: empIds.financeMgrA, organizationId: orgA, userId: users.financeMgrA.id, employeeId: "EMP0005", firstName: "Finance", lastName: "Manager", displayName: "Finance Mgr A", workEmail: "financemgr@orga.test", phone: "+91-9800000004", joiningDate: "2026-02-01", status: "active" },
      { id: empIds.staff1A, organizationId: orgA, userId: users.staff1A.id, employeeId: "EMP0011", firstName: "Staff", lastName: "One", displayName: "Staff One", workEmail: "staff1@orga.test", phone: "+91-9800000011", joiningDate: "2026-03-01", status: "active" },
      { id: empIds.staff2A, organizationId: orgA, userId: users.staff2A.id, employeeId: "EMP0012", firstName: "Staff", lastName: "Two", displayName: "Staff Two", workEmail: "staff2@orga.test", phone: "+91-9800000012", joiningDate: "2026-03-01", status: "active" },
      { id: empIds.managerA, organizationId: orgA, userId: users.managerA.id, employeeId: "EMP0013", firstName: "Manager", lastName: "Alpha", displayName: "Manager A", workEmail: "manager@orga.test", phone: "+91-9800000013", joiningDate: "2026-03-01", status: "active" },
      { id: empIds.noJoinDateA, organizationId: orgA, userId: null, employeeId: "EMP0099", firstName: "No", lastName: "JoinDate", displayName: "No JoinDate", workEmail: "nojoin@orga.test", phone: "+91-9800000099", joiningDate: null, status: "active" },
      { id: empIds.staffB, organizationId: orgB, userId: users.staffB.id, employeeId: "BET0001", firstName: "Staff", lastName: "Beta", displayName: "Staff Beta", workEmail: "staff@orgb.test", phone: "+91-9900000001", joiningDate: "2026-03-01", status: "active" },
    ]);

    // Configure Mon-Fri working days for Org A and Org B, plus Oct 2, 2026 holiday for Org A (so Oct 2026 has 21 working days)
    await db.insert(schema.workingDays).values([
      ...[0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        organizationId: orgA,
        dayOfWeek,
        isWorkingDay: dayOfWeek >= 1 && dayOfWeek <= 5,
      })),
      ...[0, 1, 2, 3, 4, 5, 6].map((dayOfWeek) => ({
        organizationId: orgB,
        dayOfWeek,
        isWorkingDay: dayOfWeek >= 1 && dayOfWeek <= 5,
      })),
    ]);
    await db.insert(schema.holidays).values({
      organizationId: orgA,
      name: "Gandhi Jayanti",
      holidayDate: "2026-10-02",
      status: "active",
    });

    // Enforce non-superuser RLS role sympowork_app for ALL runtime operations
    await pg.exec("SET ROLE sympowork_app");
  }, 60_000);

  afterAll(async () => {
    if (testState.pg) await testState.pg.close();
  });

  it("completes the full end-to-end payroll lifecycle: structure -> components -> activate -> profiles -> assign -> attendance -> calculate -> approve -> finalize -> individual pay -> payslip -> staff isolation", async () => {
    setActor(users.orgAdminA);

    // 1. Create draft salary structure
    const structRes = await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "structure",
      name: "Standard India Monthly",
      currency: "INR",
      effectiveFrom: "2026-01-01",
      description: "Full-time staff salary structure",
    }));
    expect(structRes.status).toBe(201);
    const structBody = await structRes.json();
    createdStructureId = structBody.structure.id;
    expect(structBody.structure.status).toBe("draft");

    // Cannot activate structure without components
    const emptyActivateRes = await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "activate_structure",
      structureId: createdStructureId,
    }));
    expect(emptyActivateRes.status).toBe(400);

    // 2. Add salary components (BASIC fixed earning, HRA 50% of BASIC earning, MED fixed deduction) and link them
    const basicRes = await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "component",
      code: "BASIC",
      name: "Basic Salary",
      type: "earning",
      calculationMethod: "fixed",
      taxable: true,
      proratable: true,
    }));
    expect(basicRes.status).toBe(201);
    const basicId = (await basicRes.json()).component.id;

    const hraRes = await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "component",
      code: "HRA",
      name: "House Rent Allowance",
      type: "earning",
      calculationMethod: "percentage",
      taxable: true,
      proratable: true,
    }));
    expect(hraRes.status).toBe(201);
    const hraId = (await hraRes.json()).component.id;

    const medRes = await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "component",
      code: "MED_DED",
      name: "Medical Insurance",
      type: "deduction",
      calculationMethod: "fixed",
      taxable: false,
      proratable: false,
    }));
    expect(medRes.status).toBe(201);
    const medId = (await medRes.json()).component.id;

    expect((await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "link_component",
      structureId: createdStructureId,
      componentId: basicId,
      fixedAmount: 42000,
      displayOrder: 1,
    }))).status).toBe(201);

    expect((await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "link_component",
      structureId: createdStructureId,
      componentId: hraId,
      percentage: 50,
      formulaReference: "BASIC",
      displayOrder: 2,
    }))).status).toBe(201);

    expect((await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "link_component",
      structureId: createdStructureId,
      componentId: medId,
      fixedAmount: 1000,
      displayOrder: 3,
    }))).status).toBe(201);

    // 3. Activate salary structure
    const activateRes = await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "activate_structure",
      structureId: createdStructureId,
    }));
    expect(activateRes.status).toBe(200);
    expect((await activateRes.json()).structure.status).toBe("active");

    // 4. Create eligible payroll profiles (Organization Owner is omitted from options when not marked eligible)
    const optsBefore = await (await getEmployeeOptions()).json();
    expect(optsBefore.employees.some((e: { id: string }) => e.id === empIds.ownerA)).toBe(false);

    for (const employeeId of [empIds.staff1A, empIds.staff2A, empIds.orgAdminA]) {
      const pRes = await postProfile(jsonReq("http://localhost/api/app/payroll/profiles", "POST", {
        employeeId,
        status: "eligible",
        effectiveDate: "2026-03-01",
        tdsApplicable: false,
      }));
      expect(pRes.status).toBe(201);
    }

    // 5. Assign active salary structure
    for (const employeeId of [empIds.staff1A, empIds.staff2A, empIds.orgAdminA]) {
      const aRes = await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
        employeeId,
        structureId: createdStructureId,
        effectiveFrom: "2026-03-01",
      }));
      expect(aRes.status).toBe(201);
    }

    // Overlapping assignment must be rejected with 409
    const overlapRes = await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
      employeeId: empIds.staff1A,
      structureId: createdStructureId,
      effectiveFrom: "2026-05-01",
    }));
    expect(overlapRes.status).toBe(409);

    // 6. Create payroll period for Oct 2026 (working_days basis)
    const periodRes = await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 10,
      year: 2026,
      prorationBasis: "working_days",
    }));
    expect(periodRes.status).toBe(201);
    createdPeriodId = (await periodRes.json()).period.id;

    // 7. Prepare attendance fixtures & approved arrears adjustment for Oct 2026
    // Oct 2026 Mon-Fri excluding Oct 2 holiday = 21 working days:
    // Oct 1, 5-9, 12-16, 19-23, 26-30
    const octWorkingDates = [
      "2026-10-01",
      "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09",
      "2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16",
      "2026-10-19", "2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23",
      "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30",
    ];
    expect(octWorkingDates).toHaveLength(21);

    await testState.db!.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.current_organization_id', ${orgA}, true)`);
      // staff1A: 19 present, 2 absent (Oct 29, Oct 30)
      await tx.insert(schema.attendanceRecords).values(
        octWorkingDates.map((d, idx) => ({
          organizationId: orgA,
          employeeId: empIds.staff1A,
          attendanceDate: d,
          status: idx >= 19 ? ("absent" as const) : ("present" as const),
        }))
      );
      // staff2A: 20 present + 1 valid regularized (21 present total)
      await tx.insert(schema.attendanceRecords).values(
        octWorkingDates.map((d, idx) => ({
          organizationId: orgA,
          employeeId: empIds.staff2A,
          attendanceDate: d,
          status: idx === 0 ? ("regularized" as const) : ("present" as const),
          actualFirstIn: idx === 0 ? new Date("2026-10-01T09:00:00Z") : undefined,
          actualLastOut: idx === 0 ? new Date("2026-10-01T18:00:00Z") : undefined,
        }))
      );
      // orgAdminA: 21 present
      await tx.insert(schema.attendanceRecords).values(
        octWorkingDates.map((d) => ({
          organizationId: orgA,
          employeeId: empIds.orgAdminA,
          attendanceDate: d,
          status: "present" as const,
        }))
      );
      // Approved arrears adjustment for staff1A: ₹2500
      await tx.insert(schema.payrollAdjustments).values({
        organizationId: orgA,
        periodId: createdPeriodId,
        employeeId: empIds.staff1A,
        type: "arrears",
        amount: 2500,
        reason: "September increment arrears",
        status: "approved",
        createdByUserId: users.orgAdminA.id,
        approvedByUserId: users.financeAdminA.id,
      });
    });

    // 8. Calculate payroll
    const calcRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: createdPeriodId }));
    expect(calcRes.status).toBe(201);
    const calcBody = await calcRes.json();
    createdRunId = calcBody.run.id;
    expect(calcBody.run.status).toBe("under_review");
    expect(calcBody.run.employeeCount).toBe(3);

    // 9 & 10. Inspect run details, snapshots, and breakup
    const runDetailRes = await getRunDetail(new Request(`http://localhost/api/app/payroll/runs/${createdRunId}`), {
      params: { runId: createdRunId },
    });
    expect(runDetailRes.status).toBe(200);
    const runDetail = await runDetailRes.json();
    expect(runDetail.rows).toHaveLength(3);

    const rowStaff1 = runDetail.rows.find((r: { employee: { id: string } }) => r.employee.id === empIds.staff1A);
    const rowStaff2 = runDetail.rows.find((r: { employee: { id: string } }) => r.employee.id === empIds.staff2A);
    const rowOrgAdmin = runDetail.rows.find((r: { employee: { id: string } }) => r.employee.id === empIds.orgAdminA);

    // staff1A: BASIC=42000, HRA=21000 => earnedBeforeLop=63000. 2 LOP days out of 21 = 63000 * 2 / 21 = 6000.
    // + Arrears 2500 => grossEarnings = 63000 - 6000 + 2500 = 59500. Deductions (MED_DED=1000) => netSalary = 58500.
    expect(rowStaff1.snapshot.workingDays).toBe(21);
    expect(rowStaff1.snapshot.presentDays).toBe(19);
    expect(rowStaff1.snapshot.lopDays).toBe(2);
    expect(rowStaff1.snapshot.arrears).toBe(2500);
    expect(rowStaff1.snapshot.grossEarnings).toBe(59500);
    expect(rowStaff1.snapshot.totalDeductions).toBe(1000);
    expect(rowStaff1.snapshot.netSalary).toBe(58500);
    expect(rowStaff1.salaryStructureName).toBe("Standard India Monthly");
    expect(rowStaff1.lineItems.map((l: { code: string }) => l.code)).toEqual(
      expect.arrayContaining(["BASIC", "HRA", "LOP", "ADJ_ARREARS", "MED_DED"])
    );

    // staff2A: 21 present, 0 LOP, 0 arrears => BASIC 42000 + HRA 21000 = 63000 gross, 1000 ded, 62000 net
    expect(rowStaff2.snapshot.workingDays).toBe(21);
    expect(rowStaff2.snapshot.presentDays).toBe(21);
    expect(rowStaff2.snapshot.lopDays).toBe(0);
    expect(rowStaff2.snapshot.grossEarnings).toBe(63000);
    expect(rowStaff2.snapshot.netSalary).toBe(62000);

    // orgAdminA: own payroll calculated cleanly
    expect(rowOrgAdmin.snapshot.netSalary).toBe(62000);

    // Cannot mark paid before approval/finalization
    const prematurePay = await payEmployee(
      jsonReq(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff1A}/pay`, "POST", {
        paymentDate: "2026-10-31",
        paymentReference: "EARLY-01",
      }),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    );
    expect(prematurePay.status).toBe(409);

    // 11. Complete approval workflow (Finance Admin approves in Approval Inbox)
    setActor(users.financeAdminA);
    const approvalsRes = await getApprovals();
    expect(approvalsRes.status).toBe(200);
    const approvalsBody = await approvalsRes.json();
    const payrollTask = approvalsBody.tasks.find((t: { entityType: string; entityId: string }) => t.entityType === "payroll_run" && t.entityId === createdRunId);
    expect(payrollTask).toBeDefined();
    expect(payrollTask.status).toBe("pending");

    const detailApprovalRes = await getApprovalDetail(new Request(`http://localhost/api/app/approvals/${payrollTask.id}`), {
      params: { taskId: payrollTask.id },
    });
    expect(detailApprovalRes.status).toBe(200);

    const approveRes = await actApproval(
      jsonReq(`http://localhost/api/app/approvals/${payrollTask.id}`, "POST", { action: "approve", comment: "Verified payroll totals" }),
      { params: { taskId: payrollTask.id } }
    );
    expect(approveRes.status).toBe(200);

    // 12. Finalize payroll run (ORG_ADMIN)
    setActor(users.orgAdminA);
    const finalizeRes = await finalizeRun(new Request(`http://localhost/api/app/payroll/runs/${createdRunId}/finalize`, { method: "POST" }), {
      params: { runId: createdRunId },
    });
    expect(finalizeRes.status).toBe(200);
    expect((await finalizeRes.json()).run.status).toBe("finalized");

    // 15 & 20. Before payment: payslip must NOT be accessible via admin endpoint or staff self-service
    const prePayAdminPayslip = await getAdminPayslip(
      new Request(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff1A}/payslip`),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    );
    expect(prePayAdminPayslip.status).toBe(404);

    setActor(users.staff1A);
    const prePayStaffPayslips = await (await getStaffPayslips()).json();
    expect(prePayStaffPayslips.payslips).toEqual([]);

    // 13 & 14. ORG_ADMIN records payment for staff1A ONLY (staff2A remains unpaid)
    setActor(users.orgAdminA);
    const payRes = await payEmployee(
      jsonReq(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff1A}/pay`, "POST", {
        paymentDate: "2026-10-31",
        paymentReference: "UTR-OCT-001",
      }),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    );
    expect(payRes.status).toBe(200);
    const payBody = await payRes.json();
    expect(payBody.payment.paymentStatus).toBe("paid");
    expect(payBody.payment.paymentDate).toBe("2026-10-31");
    expect(payBody.payment.paymentReference).toBe("UTR-OCT-001");

    // Verify staff2A is still unpaid and pendingPaymentCount = 2 (staff2A + orgAdminA)
    const runsAfterPay = await (await getRuns()).json();
    expect(runsAfterPay.runs[0].pendingPaymentCount).toBe(2);

    // 15, 16, 17. Retrieve & validate paid payslip for staff1A; unpaid staff2A still returns 404
    const adminPayslipRes = await getAdminPayslip(
      new Request(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff1A}/payslip`),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    );
    expect(adminPayslipRes.status).toBe(200);
    const adminPayslip = (await adminPayslipRes.json()).payslip;
    expect(adminPayslip.payslip.employeeName).toBe("Staff One");
    expect(adminPayslip.payslip.phone).toBe("+91-9800000011");
    expect(adminPayslip.payslip.officialEmail).toBe("staff1@orga.test");
    expect(adminPayslip.payslip.joiningDate).toBe("2026-03-01");
    expect(adminPayslip.period.month).toBe(10);
    expect(adminPayslip.period.year).toBe(2026);
    expect(adminPayslip.snapshot.workingDays).toBe(21);
    expect(adminPayslip.snapshot.presentDays).toBe(19);
    expect(adminPayslip.snapshot.arrears).toBe(2500);
    expect(adminPayslip.snapshot.netSalary).toBe(58500);
    expect(adminPayslip.lineItems.length).toBeGreaterThanOrEqual(4);

    const unpaidAdminPayslip = await getAdminPayslip(
      new Request(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff2A}/payslip`),
      { params: { runId: createdRunId, employeeId: empIds.staff2A } }
    );
    expect(unpaidAdminPayslip.status).toBe(404);

    // 19 & 20. Staff self-service isolation
    setActor(users.staff1A);
    const staff1PayslipsRes = await getStaffPayslips();
    expect(staff1PayslipsRes.status).toBe(200);
    const staff1Payslips = (await staff1PayslipsRes.json()).payslips;
    expect(staff1Payslips).toHaveLength(1);
    expect(staff1Payslips[0].payslip.employeeId).toBe(empIds.staff1A);
    expect(staff1Payslips[0].employee.displayName).toBe("Staff One");
    expect(staff1Payslips[0].employee.phone).toBe("+91-9800000011");
    expect(staff1Payslips[0].employee.officialEmail).toBe("staff1@orga.test");
    expect(staff1Payslips[0].employee.joiningDate).toBe("2026-03-01");
    expect(staff1Payslips[0].snapshot.netSalary).toBe(58500);

    // staff1A cannot access admin payslip endpoint for staff2A or anyone
    const staff1AdminAttempt = await getAdminPayslip(
      new Request(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff2A}/payslip`),
      { params: { runId: createdRunId, employeeId: empIds.staff2A } }
    );
    expect(staff1AdminAttempt.status).toBe(403);

    // staff2A (unpaid) sees 0 payslips
    setActor(users.staff2A);
    const staff2Payslips = (await (await getStaffPayslips()).json()).payslips;
    expect(staff2Payslips).toEqual([]);

    // ORG_ADMIN pays self (orgAdminA) and can view own paid payslip
    setActor(users.orgAdminA);
    const paySelfRes = await payEmployee(
      jsonReq(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.orgAdminA}/pay`, "POST", {
        paymentDate: "2026-10-31",
        paymentReference: "UTR-OCT-ADMIN",
      }),
      { params: { runId: createdRunId, employeeId: empIds.orgAdminA } }
    );
    expect(paySelfRes.status).toBe(200);
    const orgAdminSelfPayslips = (await (await getStaffPayslips()).json()).payslips;
    expect(orgAdminSelfPayslips).toHaveLength(1);
    expect(orgAdminSelfPayslips[0].payslip.employeeId).toBe(empIds.orgAdminA);
  }, 30_000);

  it("enforces the complete role permission matrix across API and SvelteKit page server loads", async () => {
    // 1. ORGANIZATION_OWNER: full payroll management, NO staff payslip self-service
    setActor(users.ownerA);
    const ownerCtx = await resolveTenantContext();
    await expect(loadPayrollPage({ locals: { context: Promise.resolve(ownerCtx) } } as never)).resolves.toEqual({
      canMarkPaid: true,
      canViewMyPayslips: false,
    });
    await expect(loadPayslipsPage({ locals: { context: Promise.resolve(ownerCtx) } } as never)).rejects.toMatchObject({ status: 403 });
    expect((await getRuns()).status).toBe(200);
    expect((await getStaffPayslips()).status).toBe(403);

    // 2. ORG_ADMIN: full payroll management + own payslip access
    setActor(users.orgAdminA);
    const orgAdminCtx = await resolveTenantContext();
    await expect(loadPayrollPage({ locals: { context: Promise.resolve(orgAdminCtx) } } as never)).resolves.toEqual({
      canMarkPaid: true,
      canViewMyPayslips: true,
    });
    await expect(loadPayslipsPage({ locals: { context: Promise.resolve(orgAdminCtx) } } as never)).resolves.toEqual({});

    // 3. HR_ADMIN: can view payroll & paid payslips, CANNOT mark Paid, CANNOT generate own/HR_ADMIN payslip
    setActor(users.hrAdminA);
    const hrCtx = await resolveTenantContext();
    await expect(loadPayrollPage({ locals: { context: Promise.resolve(hrCtx) } } as never)).resolves.toEqual({
      canMarkPaid: false,
      canViewMyPayslips: true,
    });
    expect((await getRuns()).status).toBe(200);
    expect((await getAdminPayslip(
      new Request(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff1A}/payslip`),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    )).status).toBe(200);
    expect((await payEmployee(
      jsonReq(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff2A}/pay`, "POST", {
        paymentDate: "2026-10-31",
        paymentReference: "HR-TRY",
      }),
      { params: { runId: createdRunId, employeeId: empIds.staff2A } }
    )).status).toBe(403);

    // 4. FINANCE_ADMIN & FINANCE_MANAGER: can view payroll & paid payslips, CANNOT mark Paid
    for (const finUser of [users.financeAdminA, users.financeMgrA]) {
      setActor(finUser);
      const finCtx = await resolveTenantContext();
      await expect(loadPayrollPage({ locals: { context: Promise.resolve(finCtx) } } as never)).resolves.toEqual({
        canMarkPaid: false,
        canViewMyPayslips: true,
      });
      expect((await getRuns()).status).toBe(200);
      expect((await payEmployee(
        jsonReq(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff2A}/pay`, "POST", {
          paymentDate: "2026-10-31",
          paymentReference: "FIN-TRY",
        }),
        { params: { runId: createdRunId, employeeId: empIds.staff2A } }
      )).status).toBe(403);
    }

    // 5. EMPLOYEE & MANAGER: NO payroll management access, EMPLOYEE sees only own paid payslips
    for (const staffUser of [users.staff1A, users.managerA]) {
      setActor(staffUser);
      const ctx = await resolveTenantContext();
      await expect(loadPayrollPage({ locals: { context: Promise.resolve(ctx) } } as never)).rejects.toMatchObject({ status: 403 });
      expect((await getPayrollConfig()).status).toBe(403);
      expect((await getPeriods()).status).toBe(403);
      expect((await getProfiles()).status).toBe(403);
      expect((await getSalaryAssignments()).status).toBe(403);
      expect((await getEmployeeOptions()).status).toBe(403);
      expect((await getRuns()).status).toBe(403);
      expect((await finalizeRun(new Request("http://localhost", { method: "POST" }), { params: { runId: createdRunId } })).status).toBe(403);
      expect((await payEmployee(
        jsonReq("http://localhost", "POST", { paymentDate: "2026-10-31", paymentReference: "STAFF-TRY" }),
        { params: { runId: createdRunId, employeeId: empIds.staff1A } }
      )).status).toBe(403);
    }

    // Verify HR_ADMIN & FINANCE_MANAGER self/peer payroll generation restrictions in an isolated period
    setActor(users.orgAdminA);
    expect((await postProfile(jsonReq("http://localhost/api/app/payroll/profiles", "POST", {
      employeeId: empIds.hrAdminA, status: "eligible", effectiveDate: "2026-03-01", tdsApplicable: false,
    }))).status).toBe(201);
    expect((await postProfile(jsonReq("http://localhost/api/app/payroll/profiles", "POST", {
      employeeId: empIds.financeAdminA, status: "eligible", effectiveDate: "2026-03-01", tdsApplicable: false,
    }))).status).toBe(201);
    expect((await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
      employeeId: empIds.hrAdminA, structureId: createdStructureId, effectiveFrom: "2026-03-01",
    }))).status).toBe(201);
    expect((await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
      employeeId: empIds.financeAdminA, structureId: createdStructureId, effectiveFrom: "2026-03-01",
    }))).status).toBe(201);

    const novPeriodRes = await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 11, year: 2026, prorationBasis: "calendar_days",
    }));
    const novPeriodId = (await novPeriodRes.json()).period.id;

    // HR_ADMIN calculates Nov 2026 -> HR_ADMIN must NOT be included in runEmployees (own/HR_ADMIN payslip excluded), while staff & finance are included
    setActor(users.hrAdminA);
    const hrRunRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: novPeriodId }));
    expect(hrRunRes.status).toBe(201);
    const hrRunId = (await hrRunRes.json()).run.id;
    const hrRunDetail = await (await getRunDetail(new Request(`http://localhost/api/app/payroll/runs/${hrRunId}`), { params: { runId: hrRunId } })).json();
    expect(hrRunDetail.rows.some((r: { employee: { id: string } }) => r.employee.id === empIds.hrAdminA)).toBe(false);
    expect(hrRunDetail.rows.some((r: { employee: { id: string } }) => r.employee.id === empIds.staff1A)).toBe(true);

    // Reject the Nov run so we can test FINANCE_MANAGER on a fresh run in Nov
    setActor(users.financeAdminA);
    const novTasks = (await (await getApprovals()).json()).tasks;
    const novTask = novTasks.find((t: { entityId: string }) => t.entityId === hrRunId);
    expect(novTask).toBeDefined();
    expect((await actApproval(jsonReq(`http://localhost/api/app/approvals/${novTask.id}`, "POST", { action: "reject", comment: "Recalc by Finance" }), { params: { taskId: novTask.id } })).status).toBe(200);

    // FINANCE_MANAGER calculates Nov 2026 -> both HR_ADMIN and FINANCE_ADMIN must be excluded!
    setActor(users.financeMgrA);
    const finRunRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: novPeriodId }));
    expect(finRunRes.status).toBe(201);
    const finRunId = (await finRunRes.json()).run.id;
    const finRunDetail = await (await getRunDetail(new Request(`http://localhost/api/app/payroll/runs/${finRunId}`), { params: { runId: finRunId } })).json();
    expect(finRunDetail.rows.some((r: { employee: { id: string } }) => r.employee.id === empIds.hrAdminA)).toBe(false);
    expect(finRunDetail.rows.some((r: { employee: { id: string } }) => r.employee.id === empIds.financeAdminA)).toBe(false);
    expect(finRunDetail.rows.some((r: { employee: { id: string } }) => r.employee.id === empIds.staff1A)).toBe(true);

    // ORG_ADMIN calculates Dec 2026 (including HR_ADMIN and FINANCE_ADMIN), approves, then HR_ADMIN & FINANCE_MANAGER try to finalize -> 403!
    setActor(users.orgAdminA);
    const decPeriodRes = await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 12, year: 2026, prorationBasis: "calendar_days",
    }));
    const decPeriodId = (await decPeriodRes.json()).period.id;
    const decRunRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: decPeriodId }));
    expect(decRunRes.status).toBe(201);
    const decRunId = (await decRunRes.json()).run.id;
    setActor(users.financeAdminA);
    const decTask = (await (await getApprovals()).json()).tasks.find((t: { entityId: string }) => t.entityId === decRunId);
    expect((await actApproval(jsonReq(`http://localhost/api/app/approvals/${decTask.id}`, "POST", { action: "approve" }), { params: { taskId: decTask.id } })).status).toBe(200);

    setActor(users.hrAdminA);
    expect((await finalizeRun(new Request("http://localhost", { method: "POST" }), { params: { runId: decRunId } })).status).toBe(403);
    setActor(users.financeMgrA);
    expect((await finalizeRun(new Request("http://localhost", { method: "POST" }), { params: { runId: decRunId } })).status).toBe(403);

    // ORGANIZATION_OWNER can finalize and mark paid even when run includes HR_ADMIN & FINANCE_ADMIN
    setActor(users.ownerA);
    expect((await finalizeRun(new Request("http://localhost", { method: "POST" }), { params: { runId: decRunId } })).status).toBe(200);
    expect((await payEmployee(
      jsonReq("http://localhost", "POST", { paymentDate: "2026-12-31", paymentReference: "UTR-DEC-FIN" }),
      { params: { runId: decRunId, employeeId: empIds.financeAdminA } }
    )).status).toBe(200);

    // Explicitly marking ORGANIZATION_OWNER eligible includes Owner in payroll options & run, while STILL denying staff payslip self-service
    expect((await postProfile(jsonReq("http://localhost/api/app/payroll/profiles", "POST", {
      employeeId: empIds.ownerA, status: "eligible", effectiveDate: "2026-03-01", tdsApplicable: false,
    }))).status).toBe(201);
    const ownerOpts = await (await getEmployeeOptions()).json();
    expect(ownerOpts.employees.some((e: { id: string }) => e.id === empIds.ownerA)).toBe(true);
    expect((await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
      employeeId: empIds.ownerA, structureId: createdStructureId, effectiveFrom: "2026-03-01",
    }))).status).toBe(201);
    const marPeriodId = (await (await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 3, year: 2027, prorationBasis: "calendar_days",
    }))).json()).period.id;
    const marRunId = (await (await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: marPeriodId }))).json()).run.id;
    const marDetail = await (await getRunDetail(new Request(`http://localhost/api/app/payroll/runs/${marRunId}`), { params: { runId: marRunId } })).json();
    expect(marDetail.rows.some((r: { employee: { id: string } }) => r.employee.id === empIds.ownerA)).toBe(true);
    setActor(users.financeAdminA);
    const marTask = (await (await getApprovals()).json()).tasks.find((t: { entityId: string }) => t.entityId === marRunId);
    expect((await actApproval(jsonReq(`http://localhost/api/app/approvals/${marTask.id}`, "POST", { action: "approve" }), { params: { taskId: marTask.id } })).status).toBe(200);
    setActor(users.ownerA);
    expect((await finalizeRun(new Request("http://localhost", { method: "POST" }), { params: { runId: marRunId } })).status).toBe(200);
    expect((await payEmployee(
      jsonReq("http://localhost", "POST", { paymentDate: "2027-03-31", paymentReference: "UTR-OWNER-1" }),
      { params: { runId: marRunId, employeeId: empIds.ownerA } }
    )).status).toBe(200);
    expect((await getStaffPayslips()).status).toBe(403);

    // Client policy helper preserves ORG_ADMIN and FINANCE_MANAGER compatibility
    expect(canClientPolicy({
      user: { id: "u", email: "a@b.c", fullName: "A", platformRole: "NONE", mustChangePassword: false },
      organization: { id: orgA, name: "Org A", timezone: "UTC" },
      membership: { organizationId: orgA, status: "active" },
      role: { id: "r", key: "ORG_ADMIN" },
      permissions: [],
      isDepartmentManager: false,
    }, "workflow.approve")).toBe(true);
    expect(canClientPolicy({
      user: { id: "u2", email: "f@b.c", fullName: "F", platformRole: "NONE", mustChangePassword: false },
      organization: { id: orgA, name: "Org A", timezone: "UTC" },
      membership: { organizationId: orgA, status: "active" },
      role: { id: "r2", key: "FINANCE_MANAGER" },
      permissions: [],
      isDepartmentManager: false,
    }, "workflow.approve")).toBe(true);
  }, 30_000);

  it("enforces tenant isolation and handles all real failure scenarios cleanly", async () => {
    // 1. Tenant isolation: Org B cannot read/modify/pay/approve Org A resources
    setActor(users.ownerB);
    expect((await getRunDetail(new Request(`http://localhost/api/app/payroll/runs/${createdRunId}`), { params: { runId: createdRunId } })).status).toBe(404);
    expect((await payEmployee(
      jsonReq("http://localhost", "POST", { paymentDate: "2026-10-31", paymentReference: "CROSS-TENANT" }),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    )).status).toBe(404);
    expect((await getAdminPayslip(
      new Request(`http://localhost/api/app/payroll/runs/${createdRunId}/employees/${empIds.staff1A}/payslip`),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    )).status).toBe(404);
    expect((await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
      employeeId: empIds.staff1A, structureId: createdStructureId, effectiveFrom: "2026-03-01",
    }))).status).toBe(404);

    // 2. Duplicate period (409), Duplicate payment (409), Retired run-level pay (410)
    setActor(users.orgAdminA);
    expect((await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 10, year: 2026, prorationBasis: "working_days",
    }))).status).toBe(409);

    expect((await payEmployee(
      jsonReq("http://localhost", "POST", { paymentDate: "2026-10-31", paymentReference: "DUP-PAY" }),
      { params: { runId: createdRunId, employeeId: empIds.staff1A } }
    )).status).toBe(409);

    expect((await retiredRunPay()).status).toBe(410);

    // 3. Draft structure cannot be assigned (422) and componentless active structure cannot be calculated (422)
    const draftStructRes = await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "structure", name: "Draft Only", currency: "INR", effectiveFrom: "2026-01-01",
    }));
    const draftStructId = (await draftStructRes.json()).structure.id;
    expect((await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
      employeeId: empIds.managerA, structureId: draftStructId, effectiveFrom: "2026-03-01",
    }))).status).toBe(422);

    // 4. Org B failure scenarios: missing payroll profile, missing salary assignment, missing joining date, ambiguous attendance, invalid regularization
    setActor(users.ownerB);
    const janBRes = await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 1, year: 2027, prorationBasis: "working_days",
    }));
    const janBId = (await janBRes.json()).period.id;

    // 4a. Missing payroll profile -> 422
    expect((await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: janBId }))).status).toBe(422);

    // 4b. Eligible profile without salary assignment -> 422
    expect((await postProfile(jsonReq("http://localhost/api/app/payroll/profiles", "POST", {
      employeeId: empIds.staffB, status: "eligible", effectiveDate: "2026-03-01", tdsApplicable: false,
    }))).status).toBe(201);
    expect((await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: janBId }))).status).toBe(422);

    // Configure Org B structure & assignment
    const structBId = (await (await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "structure", name: "Beta Standard", currency: "INR", effectiveFrom: "2026-01-01",
    }))).json()).structure.id;
    const compBId = (await (await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "component", code: "BASIC_B", name: "Basic B", type: "earning", calculationMethod: "fixed",
    }))).json()).component.id;
    await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "link_component", structureId: structBId, componentId: compBId, fixedAmount: 30000, displayOrder: 1,
    }));
    await postPayrollConfig(jsonReq("http://localhost/api/app/payroll/config", "POST", {
      action: "activate_structure", structureId: structBId,
    }));
    await postSalaryAssignment(jsonReq("http://localhost/api/app/payroll/salary-assignments", "POST", {
      employeeId: empIds.staffB, structureId: structBId, effectiveFrom: "2026-03-01",
    }));

    // 4c. Ambiguous attendance (half_day) -> 422
    await testState.db!.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.current_organization_id', ${orgB}, true)`);
      await tx.insert(schema.attendanceRecords).values({
        organizationId: orgB,
        employeeId: empIds.staffB,
        attendanceDate: "2027-01-04",
        status: "half_day",
      });
    });
    const ambigRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: janBId }));
    expect(ambigRes.status).toBe(422);
    expect((await ambigRes.json()).error.message).toContain("half_day");

    // 4d. Invalid attendance regularization (missing actualLastOut) -> 422
    await testState.db!.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.current_organization_id', ${orgB}, true)`);
      await tx.update(schema.attendanceRecords).set({
        status: "regularized",
        actualFirstIn: new Date("2027-01-04T09:00:00Z"),
        actualLastOut: null,
      }).where(and(eq(schema.attendanceRecords.organizationId, orgB), eq(schema.attendanceRecords.employeeId, empIds.staffB)));
    });
    const invalidRegRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: janBId }));
    expect(invalidRegRes.status).toBe(422);
    expect((await invalidRegRes.json()).error.message).toContain("invalid punch times");

    // 4e. Missing attendance records (after removing ambiguous record) -> documented policy calculates with 0 present & 0 LOP
    await testState.db!.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.current_organization_id', ${orgB}, true)`);
      await tx.delete(schema.attendanceRecords).where(eq(schema.attendanceRecords.organizationId, orgB));
    });
    const missingAttRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: janBId }));
    expect(missingAttRes.status).toBe(201);
    const missingAttRunId = (await missingAttRes.json()).run.id;
    const missingAttDetail = await (await getRunDetail(new Request(`http://localhost/api/app/payroll/runs/${missingAttRunId}`), { params: { runId: missingAttRunId } })).json();
    expect(missingAttDetail.rows[0].snapshot.presentDays).toBe(0);
    expect(missingAttDetail.rows[0].snapshot.lopDays).toBe(0);

    // 4f. Missing joining date on eligible employee -> 422
    setActor(users.orgAdminA);
    await postProfile(jsonReq("http://localhost/api/app/payroll/profiles", "POST", {
      employeeId: empIds.noJoinDateA, status: "eligible", effectiveDate: "2026-03-01", tdsApplicable: false,
    }));
    const janARes = await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 1, year: 2027, prorationBasis: "working_days",
    }));
    const janAId = (await janARes.json()).period.id;
    const missingJoinRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: janAId }));
    expect(missingJoinRes.status).toBe(422);
    expect((await missingJoinRes.json()).error.message).toContain("no date of joining");

    // 4g. Missing component (deactivate all active components on structure) -> 422
    await testState.db!.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.current_organization_id', ${orgB}, true)`);
      await tx.update(schema.salaryComponents).set({ active: false }).where(eq(schema.salaryComponents.organizationId, orgB));
    });
    setActor(users.ownerB);
    const febBRes = await postPeriod(jsonReq("http://localhost/api/app/payroll/periods", "POST", {
      month: 2, year: 2027, prorationBasis: "working_days",
    }));
    const febBId = (await febBRes.json()).period.id;
    const noCompRes = await postRun(jsonReq("http://localhost/api/app/payroll/runs", "POST", { periodId: febBId }));
    expect(noCompRes.status).toBe(422);
    expect((await noCompRes.json()).error.message).toContain("no active salary components");

    // 5. Schema mismatch / missing migration column error handling never leaks raw SQL
    const schemaErr = Object.assign(new Error('column "payment_status" of relation "payroll_run_employees" does not exist'), { code: "42703" });
    const errRes = errorResponse(schemaErr);
    expect(errRes.status).toBe(500);
    const errBody = await errRes.json();
    expect(errBody.error.message).toBe("Something went wrong.");
    expect(JSON.stringify(errBody)).not.toContain("payment_status");
  }, 30_000);
});
