import { and, eq } from "drizzle-orm";
import { withTenantTransaction } from "@/db/client";
import { approvalTasks, atsRequisitions, attendanceRecords, attendanceRegularizationRequests, employees, expenseClaims, expenseHistory, leaveApplications, leaveBalances, leaveTransactions, payrollPeriods, payrollRuns, workflowInstances } from "@/db/schema";
import { errorResponse, AppError } from "@/lib/errors";
import { notifyUsers } from "@/modules/notifications/service";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { authorizeAny } from "@/modules/tenancy/authorization";
import { APPROVAL_PERMISSIONS } from "@/modules/rbac/permissions";
import { actOnApprovalTask, type WorkflowAction } from "@/modules/workflows/service";
import { requirePayrollManagementRole } from "@/modules/payroll/access";

export async function GET(_request: Request, context: { params: { taskId: string } }) {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    await authorizeAny({ organizationId: tenant.organization.id, permissions: APPROVAL_PERMISSIONS });
    const { taskId } = context.params;
    const payload = await withTenantTransaction(tenant.organization.id, async (tx) => {
      const [task] = await tx.select({ task: approvalTasks, instance: workflowInstances }).from(approvalTasks).innerJoin(workflowInstances, eq(approvalTasks.workflowInstanceId, workflowInstances.id)).where(and(eq(approvalTasks.id, taskId), eq(approvalTasks.organizationId, tenant.organization!.id), eq(approvalTasks.approverUserId, tenant.user.id)));
      if (!task) throw new AppError("NOT_FOUND", "Approval task was not found.", 404);
      if (task.instance.entityType === "payroll_run") requirePayrollManagementRole(tenant);
      let detail: unknown = null;
      if (task.instance.entityType === "expense_claim") [detail] = await tx.select().from(expenseClaims).where(and(eq(expenseClaims.id, task.instance.entityId), eq(expenseClaims.organizationId, tenant.organization!.id)));
      else if (task.instance.entityType === "leave_application") [detail] = await tx.select({ application: leaveApplications, employeeName: employees.displayName }).from(leaveApplications).innerJoin(employees, eq(leaveApplications.employeeId, employees.id)).where(and(eq(leaveApplications.id, task.instance.entityId), eq(leaveApplications.organizationId, tenant.organization!.id)));
      else if (task.instance.entityType === "attendance_regularization") [detail] = await tx.select({ request: attendanceRegularizationRequests, attendance: attendanceRecords, employeeName: employees.displayName }).from(attendanceRegularizationRequests).innerJoin(attendanceRecords, eq(attendanceRegularizationRequests.attendanceId, attendanceRecords.id)).innerJoin(employees, eq(attendanceRegularizationRequests.employeeId, employees.id)).where(and(eq(attendanceRegularizationRequests.id, task.instance.entityId), eq(attendanceRegularizationRequests.organizationId, tenant.organization!.id)));
      else if (task.instance.entityType === "payroll_run") [detail] = await tx.select().from(payrollRuns).where(and(eq(payrollRuns.id, task.instance.entityId), eq(payrollRuns.organizationId, tenant.organization!.id)));
      else if (task.instance.entityType === "ats_requisition") [detail] = await tx.select().from(atsRequisitions).where(and(eq(atsRequisitions.id, task.instance.entityId), eq(atsRequisitions.organizationId, tenant.organization!.id)));
      return { task: task.task, instance: task.instance, detail };
    });
    return Response.json({ success: true, ...payload });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: { params: { taskId: string } }) {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    await authorizeAny({ organizationId: tenant.organization.id, permissions: APPROVAL_PERMISSIONS });
    const body = await request.json() as { action?: WorkflowAction; comment?: string };
    if (!body.action || !["approve", "reject", "cancel"].includes(body.action)) throw new AppError("VALIDATION_ERROR", "A valid approval action is required.", 400);
    const { taskId } = context.params;
    let recipientUserId: string | undefined;
    const result = await withTenantTransaction(tenant.organization.id, async (tx) => {
      const [targetTask] = await tx.select({ entityType: workflowInstances.entityType })
        .from(approvalTasks)
        .innerJoin(workflowInstances, eq(approvalTasks.workflowInstanceId, workflowInstances.id))
        .where(and(eq(approvalTasks.id, taskId), eq(approvalTasks.organizationId, tenant.organization!.id), eq(approvalTasks.approverUserId, tenant.user.id)));
      if (!targetTask) throw new AppError("NOT_FOUND", "Approval task was not found.", 404);
      if (targetTask.entityType === "payroll_run") requirePayrollManagementRole(tenant);
      const actionResult = await actOnApprovalTask({ organizationId: tenant.organization!.id, taskId, actorUserId: tenant.user.id, action: body.action!, comment: body.comment, transaction: tx });
      if (actionResult.entityType === "expense_claim" && actionResult.status !== "in_progress") {
        const [claim] = await tx.select().from(expenseClaims).where(and(eq(expenseClaims.id, actionResult.entityId), eq(expenseClaims.organizationId, tenant.organization!.id)));
        if (claim) { const approved = actionResult.status === "approved"; await tx.update(expenseClaims).set({ status: approved ? "approved" : "rejected", approvedAt: approved ? new Date() : undefined, rejectedAt: approved ? undefined : new Date(), updatedAt: new Date() }).where(eq(expenseClaims.id, claim.id)); await tx.insert(expenseHistory).values({ organizationId: tenant.organization!.id, claimId: claim.id, actorUserId: tenant.user.id, action: approved ? "approved" : "rejected", previousStatus: claim.status, newStatus: approved ? "approved" : "rejected", comment: body.comment }); const [employee] = await tx.select({ userId: employees.userId }).from(employees).where(eq(employees.id, claim.employeeId)); recipientUserId = employee?.userId ?? undefined; }
      } else if (actionResult.entityType === "leave_application") {
        const [application] = await tx.select().from(leaveApplications).where(and(eq(leaveApplications.id, actionResult.entityId), eq(leaveApplications.organizationId, tenant.organization!.id)));
        if (application && actionResult.status !== "in_progress") { const [balance] = await tx.select().from(leaveBalances).where(and(eq(leaveBalances.organizationId, tenant.organization!.id), eq(leaveBalances.employeeId, application.employeeId), eq(leaveBalances.leaveTypeId, application.leaveTypeId), eq(leaveBalances.leaveYear, Number(application.startDate.slice(0, 4))))); if (balance) { const approved = actionResult.status === "approved"; await tx.update(leaveApplications).set({ status: approved ? "approved" : actionResult.status === "cancelled" ? "cancelled" : "rejected", approvedAt: approved ? new Date() : undefined, rejectedAt: !approved ? new Date() : undefined, updatedAt: new Date() }).where(eq(leaveApplications.id, application.id)); await tx.update(leaveBalances).set({ pending: Math.max(0, balance.pending - application.requestedDays), consumed: approved ? balance.consumed + application.requestedDays : balance.consumed, updatedAt: new Date() }).where(eq(leaveBalances.id, balance.id)); await tx.insert(leaveTransactions).values({ organizationId: tenant.organization!.id, employeeId: application.employeeId, leaveTypeId: application.leaveTypeId, leaveBalanceId: balance.id, transactionType: approved ? "consumption" : "reservation_release", amount: application.requestedDays, referenceId: application.id, actorUserId: tenant.user.id }); } const [employee] = await tx.select({ userId: employees.userId }).from(employees).where(eq(employees.id, application.employeeId)); recipientUserId = employee?.userId ?? undefined; }
      } else if (actionResult.entityType === "attendance_regularization" && actionResult.status !== "in_progress") {
        const [regularization] = await tx.select().from(attendanceRegularizationRequests).where(and(eq(attendanceRegularizationRequests.id, actionResult.entityId), eq(attendanceRegularizationRequests.organizationId, tenant.organization!.id)));
        if (regularization) {
          const approved = actionResult.status === "approved";
          await tx.update(attendanceRegularizationRequests).set({ status: approved ? "approved" : "rejected", resolvedAt: new Date(), resolvedByUserId: tenant.user.id, updatedAt: new Date() }).where(eq(attendanceRegularizationRequests.id, regularization.id));
          if (approved) {
            let totalWorkMinutes = 0;
            let netWorkMinutes = 0;
            const lateMinutes = 0;
            const earlyDepartureMinutes = 0;
            if (regularization.requestedIn && regularization.requestedOut) {
              const inMs = new Date(regularization.requestedIn).getTime();
              const outMs = new Date(regularization.requestedOut).getTime();
              if (outMs > inMs) {
                totalWorkMinutes = Math.round((outMs - inMs) / 60000);
                netWorkMinutes = totalWorkMinutes;
              }
            }
            await tx.update(attendanceRecords).set({
              actualFirstIn: regularization.requestedIn,
              actualLastOut: regularization.requestedOut,
              totalWorkMinutes,
              netWorkMinutes,
              lateMinutes,
              earlyDepartureMinutes,
              status: "regularized",
              updatedAt: new Date(),
            }).where(eq(attendanceRecords.id, regularization.attendanceId));
          }
          const [employee] = await tx.select({ userId: employees.userId }).from(employees).where(eq(employees.id, regularization.employeeId));
          recipientUserId = employee?.userId ?? undefined;
        }
      } else if (actionResult.entityType === "payroll_run" && actionResult.status !== "in_progress") {
        const [run] = await tx.select().from(payrollRuns).where(and(eq(payrollRuns.id, actionResult.entityId), eq(payrollRuns.organizationId, tenant.organization!.id)));
        if (run) {
          const approved = actionResult.status === "approved";
          await tx.update(payrollRuns).set({ status: approved ? "approved" : "rejected", approvedAt: approved ? new Date() : undefined, reviewedAt: new Date(), updatedAt: new Date() }).where(and(eq(payrollRuns.id, run.id), eq(payrollRuns.organizationId, tenant.organization!.id)));
          if (!approved) {
            await tx.update(payrollPeriods).set({ status: "open", updatedAt: new Date() }).where(and(eq(payrollPeriods.id, run.periodId), eq(payrollPeriods.organizationId, tenant.organization!.id)));
          }
          recipientUserId = run.createdByUserId ?? undefined;
        }
      } else if (actionResult.entityType === "ats_requisition" && actionResult.status !== "in_progress") {
        const [requisition] = await tx.select().from(atsRequisitions).where(and(eq(atsRequisitions.id, actionResult.entityId), eq(atsRequisitions.organizationId, tenant.organization!.id)));
        if (requisition) { const approved = actionResult.status === "approved"; await tx.update(atsRequisitions).set({ status: approved ? "approved" : "cancelled", approvedByUserId: approved ? tenant.user.id : undefined, updatedAt: new Date() }).where(eq(atsRequisitions.id, requisition.id)); recipientUserId = requisition.createdByUserId ?? undefined; }
      }
      return actionResult;
    });
    if (recipientUserId && result.status !== "in_progress") await notifyUsers({ organizationId: tenant.organization.id, recipientUserIds: [recipientUserId], category: result.entityType === "expense_claim" ? "expense" : result.entityType === "leave_application" ? "leave" : result.entityType === "attendance_regularization" ? "attendance" : "approvals", type: `${result.entityType}.${result.status}`, title: "Approval decision recorded", message: `Your ${result.entityType.replaceAll("_", " ")} is ${result.status}.`, entityType: result.entityType, entityId: result.entityId, actionUrl: result.entityType === "payroll_run" ? "/app/payroll" : result.entityType === "expense_claim" ? "/app/expenses" : result.entityType === "leave_application" ? "/app/leave" : "/app/attendance", idempotencyKey: `approval:${result.instanceId}:${result.status}` });
    return Response.json({ success: true, result });
  } catch (error) { return errorResponse(error); }
}
