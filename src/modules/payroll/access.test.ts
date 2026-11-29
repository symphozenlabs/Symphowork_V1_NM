import { describe, expect, it } from "vitest";
import { canGenerateForEmployeeRole, canViewStaffPayslips, isPayrollManagementRole, requirePayrollManagementRole, requirePayrollOrganizationAdmin } from "./access";

describe("payroll role matrix", () => {
  it("allows organization admins to generate for every role, including themselves", () => {
    for (const admin of ["ORG_ADMIN", "ORGANIZATION_OWNER"]) {
      expect(canGenerateForEmployeeRole(admin, "HR_ADMIN", false)).toBe(true);
      expect(canGenerateForEmployeeRole(admin, "FINANCE_MANAGER", false)).toBe(true);
      expect(canGenerateForEmployeeRole(admin, admin, true)).toBe(true);
    }
  });

  it("restricts HR admins from self and HR admin generation", () => {
    expect(canGenerateForEmployeeRole("HR_ADMIN", "HR_ADMIN", true)).toBe(false);
    expect(canGenerateForEmployeeRole("HR_ADMIN", "HR_ADMIN", false)).toBe(false);
    expect(canGenerateForEmployeeRole("HR_ADMIN", "EMPLOYEE", false)).toBe(true);
  });

  it("restricts finance managers from self, finance and HR admin generation", () => {
    for (const financeRole of ["FINANCE_MANAGER", "FINANCE_ADMIN"]) {
      expect(canGenerateForEmployeeRole(financeRole, financeRole, true)).toBe(false);
      expect(canGenerateForEmployeeRole(financeRole, "FINANCE_MANAGER", false)).toBe(false);
      expect(canGenerateForEmployeeRole(financeRole, "HR_ADMIN", false)).toBe(false);
      expect(canGenerateForEmployeeRole(financeRole, "EMPLOYEE", false)).toBe(true);
    }
  });

  it("excludes non-management roles from payroll management and generation", () => {
    for (const role of ["EMPLOYEE", "MANAGER", "TEAM_LEAD", "HR_EXECUTIVE"]) {
      expect(isPayrollManagementRole(role)).toBe(false);
      expect(canGenerateForEmployeeRole(role, "EMPLOYEE", false)).toBe(false);
    }
  });

  it("enforces management and individual-payment access at the server boundary", () => {
    const context = (role: string) => ({ organization: { id: "org-1" }, role: { key: role } }) as Parameters<typeof requirePayrollManagementRole>[0];
    expect(() => requirePayrollManagementRole(context("MANAGER"))).toThrow(/not authorized/);
    expect(() => requirePayrollManagementRole(context("HR_ADMIN"))).not.toThrow();
    expect(() => requirePayrollOrganizationAdmin(context("FINANCE_MANAGER"))).toThrow(/Only an organization administrator/);
    expect(() => requirePayrollOrganizationAdmin(context("ORG_ADMIN"))).not.toThrow();
    expect(() => requirePayrollManagementRole(context("ORGANIZATION_OWNER"))).not.toThrow();
    expect(() => requirePayrollOrganizationAdmin(context("ORGANIZATION_OWNER"))).not.toThrow();
  });

  it("allows Organization Owner management access without granting staff payslip self-service", () => {
    const context = (role: string) => ({ organization: { id: "org-1" }, role: { key: role } }) as Parameters<typeof requirePayrollManagementRole>[0];
    expect(() => requirePayrollManagementRole(context("ORG_ADMIN"))).not.toThrow();
    expect(() => requirePayrollManagementRole(context("ORGANIZATION_OWNER"))).not.toThrow();
    expect(isPayrollManagementRole("ORGANIZATION_OWNER")).toBe(true);
    expect(isPayrollManagementRole("ORG_ADMIN")).toBe(true);
    expect(canViewStaffPayslips("ORGANIZATION_OWNER", true)).toBe(false);
    expect(canViewStaffPayslips("ORG_ADMIN", false)).toBe(true);
  });

  it("retains HR_ADMIN and FINANCE_MANAGER limits and denies other roles", () => {
    for (const [actor, prohibited] of [["HR_ADMIN", "HR_ADMIN"], ["FINANCE_MANAGER", "FINANCE_MANAGER"], ["FINANCE_MANAGER", "HR_ADMIN"]]) {
      expect(canGenerateForEmployeeRole(actor, prohibited, false)).toBe(false);
    }
    expect(canGenerateForEmployeeRole("HR_ADMIN", "EMPLOYEE", false)).toBe(true);
    expect(canGenerateForEmployeeRole("FINANCE_MANAGER", "EMPLOYEE", false)).toBe(true);
    expect(isPayrollManagementRole("EMPLOYEE")).toBe(false);
  });
});
