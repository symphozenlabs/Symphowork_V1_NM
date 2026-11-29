import { and, desc, eq } from "drizzle-orm";
import { approvalTasks, workflowInstances, workflowSteps } from "@/db/schema";
import { withTenantTransaction } from "@/db/client";
import { errorResponse, AppError } from "@/lib/errors";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { authorizeAny } from "@/modules/tenancy/authorization";
import { APPROVAL_PERMISSIONS } from "@/modules/rbac/permissions";

export async function GET() {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    await authorizeAny({
      organizationId: tenant.organization.id,
      permissions: APPROVAL_PERMISSIONS,
      context: tenant,
    });
    const tasks = await withTenantTransaction(tenant.organization.id, (tx) =>
      tx
        .select({
          id: approvalTasks.id,
          status: approvalTasks.status,
          assignedAt: approvalTasks.assignedAt,
          comments: approvalTasks.comments,
          entityType: workflowInstances.entityType,
          entityId: workflowInstances.entityId,
          stepName: workflowSteps.name,
        })
        .from(approvalTasks)
        .innerJoin(workflowInstances, eq(approvalTasks.workflowInstanceId, workflowInstances.id))
        .innerJoin(workflowSteps, eq(approvalTasks.workflowStepId, workflowSteps.id))
        .where(
          and(
            eq(approvalTasks.organizationId, tenant.organization!.id),
            eq(approvalTasks.approverUserId, tenant.user.id)
          )
        )
        .orderBy(desc(approvalTasks.assignedAt))
    );
    return Response.json({ success: true, tasks });
  } catch (error) {
    return errorResponse(error);
  }
}

