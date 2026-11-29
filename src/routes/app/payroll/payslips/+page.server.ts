import { error } from "@sveltejs/kit";
import { canViewStaffPayslips } from "@/modules/payroll/access";

export const load: import("./$types").PageServerLoad = async ({ locals }) => {
  const context = await locals.context;
  if (!context?.organization || !canViewStaffPayslips(context.role?.key, context.role?.key === "ORGANIZATION_OWNER")) {
    error(403, "Organization owners do not have access to Payroll or Payslips.");
  }
  return {};
};
