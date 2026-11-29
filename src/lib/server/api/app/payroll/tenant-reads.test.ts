import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const mocks = vi.hoisted(() => {
  const state: { result: unknown[]; selectResults: unknown[][]; conditions: unknown[]; order: string[]; insertValues?: unknown; insertError?: Error } = { result: [], selectResults: [], conditions: [], order: [] };
  const execute = vi.fn(async () => { state.order.push("context"); });
  const select = vi.fn(() => {
    const result = state.selectResults.shift() ?? state.result;
    const query: Record<string, any> = {};
    query.from = vi.fn(() => { state.order.push("query"); return query; });
    query.innerJoin = vi.fn(() => query);
    query.leftJoin = vi.fn(() => query);
    query.where = vi.fn((condition: unknown) => { state.conditions.push(condition); return query; });
    query.orderBy = vi.fn(async () => result);
    query.then = (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return query;
  });
  const insert = vi.fn(() => {
    const query: Record<string, any> = {};
    query.values = vi.fn((values: unknown) => { state.insertValues = values; return query; });
    query.returning = vi.fn(async () => {
      if (state.insertError) throw state.insertError;
      return [{ id: "structure-a", ...(state.insertValues as Record<string, unknown>) }];
    });
    return query;
  });
  const tx = { execute, select, insert };
  const withTenantTransaction = vi.fn(async (organizationId: string, callback: (transaction: typeof tx) => Promise<unknown>) => {
    state.order.push(`tenant:${organizationId}`);
    await execute();
    return callback(tx);
  });
  const resolveTenantContext = vi.fn();
  const authorize = vi.fn();
  const createPayrollPeriod = vi.fn();
  const assignSalaryStructure = vi.fn();
  const isOrganizationOwnerEmployee = vi.fn(async (_organizationId: string, _employeeId: string) => false);
  return { state, execute, select, insert, tx, withTenantTransaction, resolveTenantContext, authorize, createPayrollPeriod, assignSalaryStructure, isOrganizationOwnerEmployee };
});

vi.mock("@/db/client", () => ({ withTenantTransaction: mocks.withTenantTransaction }));
vi.mock("@/modules/tenancy/context", () => ({ resolveTenantContext: mocks.resolveTenantContext }));
vi.mock("@/modules/tenancy/authorization", () => ({ authorize: mocks.authorize }));
vi.mock("@/modules/employees/service", () => ({ isOrganizationOwnerEmployee: mocks.isOrganizationOwnerEmployee }));
vi.mock("@/modules/payroll/service", () => ({ createPayrollPeriod: mocks.createPayrollPeriod, assignSalaryStructure: mocks.assignSalaryStructure, getEmployeeRoleKeys: vi.fn(async () => new Map()) }));

import { GET as getPeriods } from "./periods/route";
import { GET as getEmployeeOptions } from "./employee-options/route";
import { GET as getSalaryAssignments } from "./salary-assignments/route";
import { GET as getPayrollConfig } from "./config/route";
import { POST as postPayrollConfig } from "./config/route";
import { GET as getPayrollRun } from "./runs/[runId]/route";
import { GET as getStaffPayslips } from "./payslips/route";

const organizationId = "org-tenant-a";
const dialect = new PgDialect();

function assertTenantQuery() {
  expect(mocks.withTenantTransaction).toHaveBeenCalledWith(organizationId, expect.any(Function));
  expect(mocks.state.order[0]).toBe(`tenant:${organizationId}`);
  expect(mocks.state.order).toContain("context");
  expect(mocks.state.order).toContain("query");
  const compiled = dialect.sqlToQuery(mocks.state.conditions.at(-1) as Parameters<typeof dialect.sqlToQuery>[0]);
  expect(compiled.sql).toContain("organization_id");
  expect(compiled.params).toContain(organizationId);
}

describe("payroll dashboard tenant-scoped reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.result = [];
    mocks.state.selectResults = [];
    mocks.state.conditions = [];
    mocks.state.order = [];
    mocks.state.insertValues = undefined;
    mocks.state.insertError = undefined;
    mocks.isOrganizationOwnerEmployee.mockResolvedValue(false);
    mocks.resolveTenantContext.mockResolvedValue({
      user: { id: "admin-user" },
      organization: { id: organizationId },
      membership: { organizationId, status: "active" },
      role: { key: "ORG_ADMIN" },
      permissions: [],
    });
    mocks.authorize.mockResolvedValue(undefined);
  });

  it("reads periods inside the authenticated organization's transaction", async () => {
    mocks.state.result = [{ id: "period-a" }];
    const response = await getPeriods();
    expect(response.status).toBe(200);
    expect((await response.json()).periods).toEqual([{ id: "period-a" }]);
    assertTenantQuery();
  });

  it("reads employee options inside the authenticated organization's transaction", async () => {
    mocks.state.result = [{ id: "employee-a" }];
    const response = await getEmployeeOptions();
    expect(response.status).toBe(200);
    expect((await response.json()).employees).toEqual([{ id: "employee-a" }]);
    assertTenantQuery();
  });

  it("omits the organization-owner employee record from payroll options", async () => {
    mocks.state.result = [{ id: "owner-employee" }, { id: "staff-employee" }];
    mocks.isOrganizationOwnerEmployee.mockImplementation(async (_organizationId, employeeId) => employeeId === "owner-employee");
    const response = await getEmployeeOptions();
    expect(response.status).toBe(200);
    expect((await response.json()).employees).toEqual([{ id: "staff-employee" }]);
  });

  it("includes an organization owner who has an eligible employee payroll profile", async () => {
    mocks.state.result = [{ id: "owner-employee", profileStatus: "eligible" }];
    mocks.isOrganizationOwnerEmployee.mockResolvedValue(true);
    const response = await getEmployeeOptions();
    expect(response.status).toBe(200);
    expect((await response.json()).employees).toEqual([{ id: "owner-employee", profileStatus: "eligible" }]);
  });

  it("reads salary assignments inside the authenticated organization's transaction", async () => {
    mocks.state.result = [{ assignment: { id: "assignment-a" } }];
    const response = await getSalaryAssignments();
    expect(response.status).toBe(200);
    expect((await response.json()).assignments).toEqual([{ assignment: { id: "assignment-a" } }]);
    assertTenantQuery();
  });

  it("reads payroll configuration and employee profiles inside one tenant transaction", async () => {
    mocks.state.result = [{ id: "tenant-config" }];
    const response = await getPayrollConfig();
    expect(response.status).toBe(200);
    expect(mocks.withTenantTransaction).toHaveBeenCalledWith(organizationId, expect.any(Function));
    expect(mocks.select).toHaveBeenCalledTimes(5);
    expect(mocks.state.conditions).toHaveLength(5);
    for (const condition of mocks.state.conditions) {
      const compiled = dialect.sqlToQuery(condition as Parameters<typeof dialect.sqlToQuery>[0]);
      expect(compiled.sql).toContain("organization_id");
      expect(compiled.params).toContain(organizationId);
    }
    expect(mocks.state.order).toContain("context");
    expect(mocks.state.order.filter((entry) => entry === "query")).toHaveLength(5);
  });

  it("creates a salary structure in the authenticated tenant and stores a blank end date as SQL NULL", async () => {
    const response = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "structure", name: "Monthly Standard Salary", currency: "INR", effectiveFrom: "2026-11-29", effectiveTo: "", description: "", organizationId: "attacker-org" }),
    }));
    expect(response.status).toBe(201);
    expect(mocks.state.insertValues).toMatchObject({
      organizationId,
      name: "Monthly Standard Salary",
      currency: "INR",
      effectiveFrom: "2026-11-29",
      effectiveTo: null,
      description: null,
      status: "draft",
    });
    expect(mocks.withTenantTransaction).toHaveBeenCalledWith(organizationId, expect.any(Function));
    expect(mocks.state.order).toEqual([`tenant:${organizationId}`, "context"]);
  });

  it("returns field-specific validation errors for invalid salary structure dates and currencies", async () => {
    for (const [payload, message] of [
      [{ action: "structure", name: "Monthly", currency: "INR", effectiveFrom: "29-11-2026" }, "Effective from"],
      [{ action: "structure", name: "Monthly", currency: "US D", effectiveFrom: "2026-11-29" }, "currency code"],
      [{ action: "structure", name: "Monthly", currency: "INR", effectiveFrom: "2026-11-29", effectiveTo: "2026-11-28" }, "Effective to"],
    ] as const) {
      const response = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
      }));
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain(message);
    }
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("keeps unexpected database errors generic and does not report a false success", async () => {
    mocks.state.insertError = new Error("invalid input syntax for type date");
    const response = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "structure", name: "Monthly", currency: "INR", effectiveFrom: "2026-11-29", effectiveTo: "" }),
    }));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ success: false, error: { message: "Something went wrong." } });
  });

  it("maps duplicate and invalid-date database driver codes to actionable client errors", async () => {
    mocks.state.insertError = Object.assign(new Error("duplicate key"), { code: "23505" });
    const dupResponse = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "structure", name: "Monthly", currency: "INR", effectiveFrom: "2026-11-29", effectiveTo: "" }),
    }));
    expect(dupResponse.status).toBe(409);
    expect((await dupResponse.json()).error.message).toContain("already exists");

    mocks.state.insertError = undefined;
    mocks.state.selectResults = [[]];
    const dupComponentRes = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "component", code: "BASIC", name: "Basic", type: "earning", calculationMethod: "fixed" }),
    }));
    expect(dupComponentRes.status).toBe(201);

    mocks.state.selectResults = [[{ id: "comp-1" }]];
    const conflictCompRes = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "component", code: "BASIC", name: "Basic", type: "earning", calculationMethod: "fixed" }),
    }));
    expect(conflictCompRes.status).toBe(409);
    expect((await conflictCompRes.json()).error.message).toContain("already exists");
  });

  it("allows HR_ADMIN and FINANCE_MANAGER to create draft structures and denies EMPLOYEE", async () => {
    for (const roleKey of ["HR_ADMIN", "FINANCE_MANAGER", "ORGANIZATION_OWNER", "ORG_ADMIN"]) {
      mocks.resolveTenantContext.mockResolvedValue({
        user: { id: "mgr-user" }, organization: { id: organizationId }, membership: { organizationId, status: "active" }, role: { key: roleKey }, permissions: [],
      });
      const res = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "structure", name: "Monthly Standard Salary", currency: "INR", effectiveFrom: "2026-11-29", effectiveTo: "" }),
      }));
      expect(res.status).toBe(201);
    }

    mocks.resolveTenantContext.mockResolvedValue({
      user: { id: "staff-user" }, organization: { id: organizationId }, membership: { organizationId, status: "active" }, role: { key: "EMPLOYEE" }, permissions: [],
    });
    const denied = await postPayrollConfig(new Request("http://localhost/api/app/payroll/config", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "structure", name: "Monthly Standard Salary", currency: "INR", effectiveFrom: "2026-11-29", effectiveTo: "" }),
    }));
    expect(denied.status).toBe(403);
  });

  it("retains the existing payroll management role gate", async () => {
    mocks.resolveTenantContext.mockResolvedValue({
      user: { id: "staff-user" }, organization: { id: organizationId }, role: { key: "EMPLOYEE" }, permissions: [],
    });
    const response = await getPeriods();
    expect(response.status).toBe(403);
    expect(mocks.withTenantTransaction).not.toHaveBeenCalled();
  });

  it("allows organization-owner management API access but blocks owner staff-payslip access", async () => {
    mocks.resolveTenantContext.mockResolvedValue({
      user: { id: "owner-user" }, organization: { id: organizationId }, role: { key: "ORGANIZATION_OWNER" }, permissions: [],
    });
    expect((await getPeriods()).status).toBe(200);
    expect((await getStaffPayslips()).status).toBe(403);
    expect(mocks.withTenantTransaction).toHaveBeenCalledWith(organizationId, expect.any(Function));
  });

  it("reads payroll run details and joined employee rows in one tenant transaction", async () => {
    mocks.state.selectResults = [[{ run: { id: "run-a" }, period: { id: "period-a" } }], []];
    const response = await getPayrollRun(new Request("http://localhost/api/app/payroll/runs/run-a"), { params: { runId: "run-a" } });
    expect(response.status).toBe(200);
    expect((await response.json()).rows).toEqual([]);
    expect(mocks.withTenantTransaction).toHaveBeenCalledWith(organizationId, expect.any(Function));
    expect(mocks.state.order[0]).toBe(`tenant:${organizationId}`);
    expect(mocks.state.order).toContain("context");
    const runCondition = new PgDialect().sqlToQuery(mocks.state.conditions[0] as Parameters<PgDialect["sqlToQuery"]>[0]);
    expect(runCondition.sql).toContain("organization_id");
    expect(runCondition.params).toContain(organizationId);
  });
});
