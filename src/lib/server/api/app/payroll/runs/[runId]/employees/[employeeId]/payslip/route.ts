import { errorResponse, AppError } from "@/lib/errors";
import { getPaidEmployeePayslip } from "@/modules/payroll/service";
import { requirePayrollManagementRole } from "@/modules/payroll/access";
import { resolveTenantContext } from "@/modules/tenancy/context";

export async function GET(_request: Request, route: { params: { runId: string; employeeId: string } }) {
  try {
    const tenant = await resolveTenantContext();
    requirePayrollManagementRole(tenant);
    const payslip = await getPaidEmployeePayslip({
      organizationId: tenant.organization.id,
      userId: tenant.user.id,
      runId: route.params.runId,
      employeeId: route.params.employeeId,
    });
    return Response.json({ success: true, payslip });
  } catch (error) {
    return errorResponse(error);
  }
}
