import { errorResponse, AppError } from "@/lib/errors";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { listEmployeePayslips } from "@/modules/payroll/service";
import { canViewStaffPayslips } from "@/modules/payroll/access";
export async function GET() { try { const tenant = await resolveTenantContext(); if (!tenant.organization || !canViewStaffPayslips(tenant.role?.key, tenant.role?.key === "ORGANIZATION_OWNER")) throw new AppError("FORBIDDEN", "You can only view your own paid employee payslips.", 403); return Response.json({ success: true, payslips: await listEmployeePayslips({ organizationId: tenant.organization.id, userId: tenant.user.id }) }); } catch (error) { return errorResponse(error); } }
