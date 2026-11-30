import { AppError, errorResponse } from "@/lib/errors";
import { processExpiredSuspensions } from "@/modules/employees/suspension";
import { authorize } from "@/modules/tenancy/authorization";
import { resolveTenantContext } from "@/modules/tenancy/context";

export async function POST() {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization || tenant.membership?.status !== "active") {
      throw new AppError("FORBIDDEN", "An active organization membership is required.", 403);
    }
    const roleKey = tenant.role?.key;
    if (!["ORGANIZATION_OWNER", "ORG_ADMIN", "HR_ADMIN"].includes(roleKey ?? "")) {
      throw new AppError("FORBIDDEN", "Only Organization Owner or HR Admin can trigger suspension expiry.", 403);
    }
    await authorize({
      organizationId: tenant.organization.id,
      permission: "employee.reactivate",
      context: tenant,
    });
    const result = await processExpiredSuspensions({ organizationId: tenant.organization.id });
    return Response.json({ success: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}
