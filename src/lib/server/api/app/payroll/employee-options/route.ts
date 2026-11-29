import { and, asc, eq, inArray } from "drizzle-orm";
import { withTenantTransaction } from "@/db/client";
import { departments, designations, employeePayrollProfiles, employees } from "@/db/schema";
import { errorResponse, AppError } from "@/lib/errors";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { authorize } from "@/modules/tenancy/authorization";
import { requirePayrollManagementRole } from "@/modules/payroll/access";
import { isOrganizationOwnerEmployee } from "@/modules/employees/service";

export async function GET() {
  try {
    const tenant = await resolveTenantContext();
    requirePayrollManagementRole(tenant);
    await authorize({ organizationId: tenant.organization.id, permission: "payroll.view" });

    const availableEmployees = await withTenantTransaction(tenant.organization.id, async (tx) => {
      const rows = await tx
      .select({
        id: employees.id,
        displayName: employees.displayName,
        employeeId: employees.employeeId,
        joiningDate: employees.joiningDate,
        designation: designations.name,
        department: departments.name,
        profileStatus: employeePayrollProfiles.status,
      })
      .from(employees)
      .leftJoin(employeePayrollProfiles, and(eq(employeePayrollProfiles.employeeId, employees.id), eq(employeePayrollProfiles.organizationId, tenant.organization!.id)))
      .leftJoin(designations, and(eq(employees.designationId, designations.id), eq(designations.organizationId, tenant.organization!.id)))
      .leftJoin(departments, and(eq(employees.departmentId, departments.id), eq(departments.organizationId, tenant.organization!.id)))
      .where(
        and(
          eq(employees.organizationId, tenant.organization.id),
          inArray(employees.status, ["active", "probation", "confirmed", "notice_period"])
        )
      )
      .orderBy(asc(employees.displayName));
      const payrollEmployees = [];
      for (const employee of rows) {
        const isOwner = await isOrganizationOwnerEmployee(tenant.organization!.id, employee.id, tx);
        if (!isOwner || employee.profileStatus === "eligible") payrollEmployees.push(employee);
      }
      return payrollEmployees;
    });
    return Response.json({ success: true, employees: availableEmployees });
  } catch (error) {
    return errorResponse(error);
  }
}
