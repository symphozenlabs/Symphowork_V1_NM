import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";

const mocks = vi.hoisted(() => {
  const state: { result: unknown[]; selectResults: unknown[][]; conditions: unknown[]; order: string[] } = { result: [], selectResults: [], conditions: [], order: [] };
  const select = vi.fn(() => {
    const result = state.selectResults.shift() ?? state.result;
    const query: Record<string, any> = {};
    query.from = vi.fn(() => { state.order.push("query"); return query; });
    query.innerJoin = vi.fn(() => query);
    query.where = vi.fn((condition: unknown) => { state.conditions.push(condition); return query; });
    query.orderBy = vi.fn(async () => result);
    query.then = (resolve: (value: unknown[]) => unknown, reject: (reason: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
    return query;
  });
  const tx = { select };
  const withTenantTransaction = vi.fn(async (organizationId: string, callback: (transaction: typeof tx) => Promise<unknown>) => {
    state.order.push(`tenant:${organizationId}`);
    return callback(tx);
  });
  const withTenantUserTransaction = vi.fn(async (organizationId: string, userId: string, callback: (transaction: typeof tx) => Promise<unknown>) => {
    state.order.push(`tenant-user:${organizationId}:${userId}`, "user-context", "tenant-query");
    return callback(tx);
  });
  const resolveTenantContext = vi.fn();
  const requireLinkedEmployee = vi.fn(async () => ({ id: "employee-a", displayName: "Employee A", employeeId: "EMP-001" }));
  const isOrganizationOwnerEmployee = vi.fn(async (_organizationId: string, _employeeId: string) => false);
  return { state, select, tx, withTenantTransaction, withTenantUserTransaction, resolveTenantContext, requireLinkedEmployee, isOrganizationOwnerEmployee };
});

vi.mock("@/db/client", () => ({ withTenantTransaction: mocks.withTenantTransaction, withTenantUserTransaction: mocks.withTenantUserTransaction, db: {} }));
vi.mock("@/modules/tenancy/context", () => ({ resolveTenantContext: mocks.resolveTenantContext }));
vi.mock("@/modules/tenancy/authorization", () => ({ authorize: vi.fn(), authorizeAny: vi.fn() }));
vi.mock("@/lib/audit", () => ({ recordAudit: vi.fn(), recordAuditInTransaction: vi.fn() }));
vi.mock("@/modules/workflows/service", () => ({ createWorkflowInstance: vi.fn(), ensureDefaultWorkflow: vi.fn() }));
vi.mock("@/modules/notifications/service", () => ({ notifyUsers: vi.fn() }));
vi.mock("@/modules/employees/service", () => ({ getOrEnsureEmployeeForUser: vi.fn(), requireLinkedEmployee: mocks.requireLinkedEmployee, isOrganizationOwnerEmployee: mocks.isOrganizationOwnerEmployee }));

import { getPaidEmployeePayslip, hasValidRegularizedPunchWindow, listEmployeePayslips, listEmployeePayrollProfiles, listPayrollRuns } from "./service";

describe("listPayrollRuns tenant-scoped query", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.result = [{ id: "run-tenant-a" }];
    mocks.state.selectResults = [];
    mocks.state.conditions = [];
    mocks.state.order = [];
    mocks.isOrganizationOwnerEmployee.mockResolvedValue(false);
    mocks.resolveTenantContext.mockResolvedValue({
      user: { id: "admin-user" },
      organization: { id: "org-tenant-a" },
      membership: { organizationId: "org-tenant-a", status: "active" },
      role: { key: "ORG_ADMIN" },
      permissions: [],
    });
  });

  it("executes the payroll-run read inside the same organization's transaction", async () => {
    mocks.state.selectResults = [[{ id: "run-tenant-a", employeeCount: 8, grossTotal: 800, deductionTotal: 80, netTotal: 720, employerContributionTotal: 0 }], [], []];
    const rows = await listPayrollRuns({ organizationId: "org-tenant-a", userId: "admin-user" });
    expect(rows).toEqual([{ id: "run-tenant-a", employeeCount: 0, pendingPaymentCount: 0, grossTotal: 0, deductionTotal: 0, netTotal: 0, employerContributionTotal: 0 }]);
    expect(mocks.withTenantTransaction).toHaveBeenCalledWith("org-tenant-a", expect.any(Function));
    expect(mocks.state.order).toEqual(["tenant:org-tenant-a", "query", "query"]);
    const compiled = new PgDialect().sqlToQuery(mocks.state.conditions[0] as Parameters<PgDialect["sqlToQuery"]>[0]);
    expect(compiled.sql).toContain("organization_id");
    expect(compiled.params).toContain("org-tenant-a");
  });

  it("retains an organization owner who already has an eligible payroll run row in summaries", async () => {
    mocks.isOrganizationOwnerEmployee.mockImplementation(async (_organizationId, employeeId) => employeeId === "owner-employee");
    mocks.state.selectResults = [
      [{ id: "legacy-run", employeeCount: 2, grossTotal: 1500, deductionTotal: 0, netTotal: 1500, employerContributionTotal: 0 }],
      [{ id: "owner-row", employeeId: "owner-employee" }, { id: "staff-row", employeeId: "staff-employee" }],
      [{ grossEarnings: 500, totalDeductions: 0, netSalary: 500, employerContributions: 0 }, { grossEarnings: 1000, totalDeductions: 0, netSalary: 1000, employerContributions: 0 }],
    ];
    const [summary] = await listPayrollRuns({ organizationId: "org-tenant-a", userId: "admin-user" });
    expect(summary.employeeCount).toBe(2);
    expect(summary.grossTotal).toBe(1500);
    expect(summary.netTotal).toBe(1500);
  });

  it("executes the profile/configuration read inside the same organization's transaction", async () => {
    mocks.state.result = [{ profile: { employeeId: "employee-a" }, employee: { id: "employee-a" } }];
    const rows = await listEmployeePayrollProfiles({ organizationId: "org-tenant-a", userId: "admin-user" });
    expect(rows).toEqual([{ profile: { employeeId: "employee-a" }, employee: { id: "employee-a" } }]);
    expect(mocks.withTenantTransaction).toHaveBeenCalledWith("org-tenant-a", expect.any(Function));
    const compiled = new PgDialect().sqlToQuery(mocks.state.conditions[0] as Parameters<PgDialect["sqlToQuery"]>[0]);
    expect(compiled.sql).toContain("organization_id");
    expect(compiled.params).toContain("org-tenant-a");
  });

  it("does not return payroll profile data for an organization-owner employee", async () => {
    mocks.state.result = [{ profile: { employeeId: "owner-employee", status: "eligible" }, employee: { id: "owner-employee" } }];
    mocks.isOrganizationOwnerEmployee.mockResolvedValue(true);
    const rows = await listEmployeePayrollProfiles({ organizationId: "org-tenant-a", userId: "admin-user" });
    expect(rows).toEqual([{ profile: { employeeId: "owner-employee", status: "eligible" }, employee: { id: "owner-employee" } }]);
  });

  it("lists only paid payslips for the session-linked employee in a user-scoped tenant transaction", async () => {
    mocks.state.selectResults = [[{ payslip: { id: "payslip-a" }, snapshot: { id: "snapshot-a" } }], []];
    const rows = await listEmployeePayslips({ organizationId: "org-tenant-a", userId: "staff-user-a" });
    expect(rows).toHaveLength(1);
    expect(mocks.requireLinkedEmployee).toHaveBeenCalledWith("org-tenant-a", "staff-user-a", mocks.tx);
    expect(mocks.withTenantUserTransaction).toHaveBeenCalledWith("org-tenant-a", "staff-user-a", expect.any(Function));
    expect(mocks.state.order.slice(0, 3)).toEqual(["tenant-user:org-tenant-a:staff-user-a", "user-context", "tenant-query"]);
    const compiled = new PgDialect().sqlToQuery(mocks.state.conditions[0] as Parameters<PgDialect["sqlToQuery"]>[0]);
    expect(compiled.sql).toContain("payment_status");
    expect(compiled.params).toEqual(expect.arrayContaining(["org-tenant-a", "employee-a", "paid"]));
  });

  it("blocks a linked organization-owner employee from staff payslips", async () => {
    mocks.isOrganizationOwnerEmployee.mockResolvedValue(true);
    await expect(listEmployeePayslips({ organizationId: "org-tenant-a", userId: "owner-user" })).rejects.toThrow(/cannot use staff payslip self-service/);
  });

  it("requires a paid row matching the requested organization, run, and employee for admin preview", async () => {
    mocks.state.selectResults = [[{ payslip: { id: "payslip-a" }, runEmployee: { paymentStatus: "paid" }, snapshot: { id: "snapshot-a" } }], []];
    await getPaidEmployeePayslip({ organizationId: "org-tenant-a", userId: "admin-user", runId: "run-a", employeeId: "employee-a" });
    const compiled = new PgDialect().sqlToQuery(mocks.state.conditions[0] as Parameters<PgDialect["sqlToQuery"]>[0]);
    expect(compiled.sql).toContain("payment_status");
    expect(compiled.params).toEqual(expect.arrayContaining(["org-tenant-a", "run-a", "employee-a", "paid"]));
  });

  it("rejects approved regularizations with missing or reversed punch times", () => {
    expect(hasValidRegularizedPunchWindow(null, new Date())).toBe(false);
    expect(hasValidRegularizedPunchWindow(new Date("2026-10-01T10:00:00Z"), new Date("2026-10-01T09:00:00Z"))).toBe(false);
    expect(hasValidRegularizedPunchWindow(new Date("2026-10-01T09:00:00Z"), new Date("2026-10-01T10:00:00Z"))).toBe(true);
  });
});
