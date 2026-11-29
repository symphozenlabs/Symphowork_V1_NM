import { AppError } from "@/lib/errors";
import type { TenantContext } from "@/modules/tenancy/context";

export type PayrollManagementRole = "ORG_ADMIN" | "ORGANIZATION_OWNER" | "HR_ADMIN" | "FINANCE_MANAGER" | "FINANCE_ADMIN";

const isOrgAdmin = (roleKey: string | null | undefined) =>
  roleKey === "ORG_ADMIN" || roleKey === "ORGANIZATION_OWNER";
const isFinanceManager = (roleKey: string | null | undefined) =>
  roleKey === "FINANCE_MANAGER" || roleKey === "FINANCE_ADMIN";

export function isPayrollOrganizationAdminRole(roleKey: string | null | undefined): boolean {
  return isOrgAdmin(roleKey);
}

export function isPayrollManagementRole(roleKey: string | null | undefined): boolean {
  return isOrgAdmin(roleKey) || roleKey === "HR_ADMIN" || isFinanceManager(roleKey);
}

export function canViewStaffPayslips(roleKey: string | null | undefined, isOrganizationOwnerEmployee: boolean): boolean {
  return roleKey !== "ORGANIZATION_OWNER" && !isOrganizationOwnerEmployee;
}

export function canGenerateForEmployeeRole(actorRole: string, targetRole: string | null, isSelf: boolean): boolean {
  if (isOrgAdmin(actorRole)) return true;
  if (!targetRole) return false;
  if (actorRole === "HR_ADMIN") return !isSelf && targetRole !== "HR_ADMIN";
  if (isFinanceManager(actorRole)) {
    return !isSelf && targetRole !== "HR_ADMIN" && !isFinanceManager(targetRole);
  }
  return false;
}

export function requirePayrollManagementRole(context: TenantContext): asserts context is Extract<TenantContext, { organization: NonNullable<TenantContext["organization"]> }> {
  if (!context.organization || !isPayrollManagementRole(context.role?.key)) {
    throw new AppError("FORBIDDEN", "You are not authorized to access payroll management.", 403);
  }
}

export function requirePayrollOrganizationAdmin(context: TenantContext): asserts context is Extract<TenantContext, { organization: NonNullable<TenantContext["organization"]> }> {
  if (!context.organization || !isOrgAdmin(context.role?.key)) {
    throw new AppError("FORBIDDEN", "Only an organization administrator can record employee salary payments.", 403);
  }
}
