import { errorResponse, AppError } from "@/lib/errors";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { calculatePayrollRun, listPayrollRuns } from "@/modules/payroll/service";
import { requirePayrollManagementRole } from "@/modules/payroll/access";
export async function GET() { try { const tenant = await resolveTenantContext(); requirePayrollManagementRole(tenant); return Response.json({ success: true, runs: await listPayrollRuns({ organizationId: tenant.organization.id, userId: tenant.user.id }) }); } catch (error) { return errorResponse(error); } }
export async function POST(request: Request) { try { const tenant = await resolveTenantContext(); requirePayrollManagementRole(tenant); const body = await request.json() as { periodId?: string }; if (!body.periodId) throw new AppError("VALIDATION_ERROR", "Period is required.", 400); return Response.json({ success: true, run: await calculatePayrollRun({ organizationId: tenant.organization.id, userId: tenant.user.id, periodId: body.periodId }) }, { status: 201 }); } catch (error) { return errorResponse(error); } }
