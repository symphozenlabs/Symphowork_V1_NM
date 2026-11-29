import { errorResponse, AppError } from "@/lib/errors";
import { markPayrollEmployeePaid } from "@/modules/payroll/service";
import { requirePayrollOrganizationAdmin } from "@/modules/payroll/access";
import { resolveTenantContext } from "@/modules/tenancy/context";

export async function POST(request: Request, route: { params: { runId: string; employeeId: string } }) {
  try {
    const tenant = await resolveTenantContext();
    requirePayrollOrganizationAdmin(tenant);
    const body = await request.json() as { paymentDate?: string; paymentReference?: string };
    if (!body.paymentDate) throw new AppError("VALIDATION_ERROR", "Payment date is required.", 400);
    const payment = await markPayrollEmployeePaid({
      organizationId: tenant.organization.id,
      userId: tenant.user.id,
      runId: route.params.runId,
      employeeId: route.params.employeeId,
      paymentDate: body.paymentDate,
      paymentReference: body.paymentReference ?? "",
    });
    return Response.json({ success: true, payment });
  } catch (error) {
    return errorResponse(error);
  }
}
