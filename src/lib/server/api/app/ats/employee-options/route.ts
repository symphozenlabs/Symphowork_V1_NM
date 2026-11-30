import { and, asc, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { employees } from "@/db/schema";
import { errorResponse, AppError } from "@/lib/errors";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { authorize } from "@/modules/tenancy/authorization";
import { tenantApiRead } from "@/lib/server/tenant-api-read";
import { buildEmployeeDirectoryVisibilitySql } from "@/modules/employees/visibility";

export async function GET() {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    await authorize({ organizationId: tenant.organization.id, permission: "ats.view" });

    const visibilitySql = buildEmployeeDirectoryVisibilitySql({
      userId: tenant.user.id,
      roleKey: tenant.role?.key ?? null,
      platformRole: tenant.user.platformRole,
    });

    const organizationId = tenant.organization.id;
    const rows = await tenantApiRead(tenant, (tx) => (tx ?? db)
      .select({
        id: employees.id,
        displayName: employees.displayName,
        employeeId: employees.employeeId,
      })
      .from(employees)
      .where(
        and(
          eq(employees.organizationId, organizationId),
          inArray(employees.status, ["active", "probation", "confirmed", "notice_period"]),
          ...(visibilitySql ? [visibilitySql] : [])
        )
      )
      .orderBy(asc(employees.displayName)));

    return Response.json({ success: true, employees: rows });
  } catch (error) {
    return errorResponse(error);
  }
}
