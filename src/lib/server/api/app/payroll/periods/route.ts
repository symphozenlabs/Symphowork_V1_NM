import { errorResponse, AppError } from "@/lib/errors";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { authorize } from "@/modules/tenancy/authorization";
import { createPayrollPeriod } from "@/modules/payroll/service";
import { requirePayrollManagementRole } from "@/modules/payroll/access";
import { withTenantTransaction } from "@/db/client";
import { payrollPeriods } from "@/db/schema";
import { desc, eq } from "drizzle-orm";
export async function GET() { try { const tenant = await resolveTenantContext(); requirePayrollManagementRole(tenant); await authorize({ organizationId: tenant.organization.id, permission: "payroll.view" }); const periods = await withTenantTransaction(tenant.organization.id, (tx) => tx.select().from(payrollPeriods).where(eq(payrollPeriods.organizationId, tenant.organization!.id)).orderBy(desc(payrollPeriods.year), desc(payrollPeriods.month))); return Response.json({ success: true, periods }); } catch (error) { return errorResponse(error); } }
export async function POST(request: Request) { try { const tenant = await resolveTenantContext(); requirePayrollManagementRole(tenant); const body = await request.json() as { month?: number; year?: number; prorationBasis?: "calendar_days" | "working_days" }; if (!body.month || !body.year || !body.prorationBasis) throw new AppError("VALIDATION_ERROR", "Month, year, and proration basis are required.", 400); return Response.json({ success: true, period: await createPayrollPeriod({ organizationId: tenant.organization.id, userId: tenant.user.id, month: body.month, year: body.year, prorationBasis: body.prorationBasis }) }, { status: 201 }); } catch (error) { return errorResponse(error); } }
