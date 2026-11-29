import { and, asc, eq, inArray } from "drizzle-orm";
import { withTenantTransaction } from "@/db/client";
import { departments, designations, employees, payrollCalculationSnapshots, payrollLineItems, payrollPeriods, payrollRunEmployees, payrollRuns } from "@/db/schema";
import { errorResponse, AppError } from "@/lib/errors";
import { requirePayrollManagementRole, } from "@/modules/payroll/access";
import { getEmployeeRoleKeys } from "@/modules/payroll/service";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { authorize } from "@/modules/tenancy/authorization";

export async function GET(_request: Request, route: { params: { runId: string } }) {
  try {
    const tenant = await resolveTenantContext();
    requirePayrollManagementRole(tenant);
    const organizationId = tenant.organization.id;
    await authorize({ organizationId, permission: "payroll.view" });
    const { runId } = route.params;
    const data = await withTenantTransaction(organizationId, async (tx) => {
      const [run] = await tx.select({ run: payrollRuns, period: payrollPeriods })
        .from(payrollRuns)
        .innerJoin(payrollPeriods, eq(payrollRuns.periodId, payrollPeriods.id))
        .where(and(eq(payrollRuns.id, runId), eq(payrollRuns.organizationId, organizationId), eq(payrollPeriods.organizationId, organizationId)));
      if (!run) throw new AppError("NOT_FOUND", "Payroll run was not found.", 404);
      const rows = await tx.select({
        runEmployee: payrollRunEmployees,
        employee: employees,
        snapshot: payrollCalculationSnapshots,
        departmentName: departments.name,
        designationName: designations.name,
      })
        .from(payrollRunEmployees)
        .innerJoin(employees, eq(payrollRunEmployees.employeeId, employees.id))
        .leftJoin(payrollCalculationSnapshots, eq(payrollCalculationSnapshots.runEmployeeId, payrollRunEmployees.id))
        .leftJoin(departments, and(eq(employees.departmentId, departments.id), eq(departments.organizationId, organizationId)))
        .leftJoin(designations, and(eq(employees.designationId, designations.id), eq(designations.organizationId, organizationId)))
        .where(and(eq(payrollRunEmployees.runId, runId), eq(payrollRunEmployees.organizationId, organizationId), eq(employees.organizationId, organizationId)))
        .orderBy(asc(employees.displayName));
      const visibleRows = rows;
      const roleKeys = await getEmployeeRoleKeys(organizationId, visibleRows.flatMap((row) => row.employee.userId ? [row.employee.userId] : []), tx);
      const snapshotIds = visibleRows.flatMap((row) => row.snapshot ? [row.snapshot.id] : []);
      const lineItems = snapshotIds.length
        ? await tx.select().from(payrollLineItems).where(and(eq(payrollLineItems.organizationId, organizationId), inArray(payrollLineItems.snapshotId, snapshotIds)))
        : [];
      return {
        run: run.run,
        period: run.period,
        rows: visibleRows.map((row) => {
          let salaryStructureName: string | null = null;
          try { salaryStructureName = (JSON.parse(row.snapshot?.inputSnapshot ?? "{}") as { salaryStructureName?: string }).salaryStructureName ?? null; } catch { /* Keep missing legacy snapshot metadata null. */ }
          return {
            ...row,
            employeeRole: row.employee.userId ? roleKeys.get(row.employee.userId) ?? null : null,
            salaryStructureName,
            lineItems: lineItems.filter((item) => item.snapshotId === row.snapshot?.id),
          };
        }),
      };
    });
    return Response.json({ success: true, ...data });
  } catch (error) {
    return errorResponse(error);
  }
}
