import { error } from "@sveltejs/kit";
import { isPayrollManagementRole, isPayrollOrganizationAdminRole } from "@/modules/payroll/access";

export const load: import("./$types").PageServerLoad = async ({ locals }) => {
  const context = await locals.context;
  if (!context?.organization || !isPayrollManagementRole(context.role?.key)) error(403, "You are not authorized to access payroll management.");
  return {
    canMarkPaid: isPayrollOrganizationAdminRole(context.role?.key),
    canViewMyPayslips: context.role?.key !== "ORGANIZATION_OWNER",
  };
};
