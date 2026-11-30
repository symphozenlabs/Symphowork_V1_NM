import { eq } from "drizzle-orm";
import { employees } from "@/db/schema";
import { errorResponse, AppError } from "@/lib/errors";
import { assertActiveMembership, resolveTenantContext } from "@/modules/tenancy/context";
import { employeeInputSchema } from "@/modules/employees/validation";
import { getOrEnsureEmployeeForUser } from "@/modules/employees/service";
import { tenantApiRead } from "@/lib/server/tenant-api-read";
import { tenantApiWrite } from "@/lib/server/tenant-api-write";

export async function GET() {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    const organizationId = tenant.organization.id;
    const employee = tenant.membership
      ? await tenantApiRead(tenant, (tx) =>
          getOrEnsureEmployeeForUser(organizationId, tenant.user.id, tx, {
            user: tenant.user,
            roleKey: tenant.role?.key,
            membership: tenant.membership ?? undefined,
          })
        )
      : await getOrEnsureEmployeeForUser(organizationId, tenant.user.id);
    return Response.json({ success: true, employee });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: Request) {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    assertActiveMembership(tenant);
    const organizationId = tenant.organization.id;
    const changes = employeeInputSchema
      .pick({ firstName: true, middleName: true, lastName: true, personalEmail: true, phone: true })
      .partial()
      .parse(await request.json());
    const updated = await tenantApiWrite(tenant, async (tx) => {
      const client = tx!;
      const employee = await getOrEnsureEmployeeForUser(organizationId, tenant.user.id, client, {
        user: tenant.user,
        roleKey: tenant.role?.key,
        membership: tenant.membership ?? undefined,
      });
      const [row] = await client
        .update(employees)
        .set({
          ...changes,
          displayName: [
            changes.firstName ?? employee.firstName,
            changes.middleName ?? employee.middleName,
            changes.lastName ?? employee.lastName,
          ]
            .filter(Boolean)
            .join(" "),
          updatedAt: new Date(),
        })
        .where(eq(employees.id, employee.id))
        .returning();
      return row;
    });
    return Response.json({ success: true, employee: updated });
  } catch (error) {
    return errorResponse(error);
  }
}
