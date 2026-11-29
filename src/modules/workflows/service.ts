import { and, asc, eq, inArray } from "drizzle-orm";
import { db, withTenantTransaction, type DbTransaction } from "@/db/client";
import { approvalHistory, approvalTasks, employees, memberships, roles, workflowDefinitions, workflowInstances, workflowSteps, workflowVersions } from "@/db/schema";
import { AppError } from "@/lib/errors";
import { recordAudit, recordAuditInTransaction } from "@/lib/audit";

export type WorkflowAction = "approve" | "reject" | "cancel";
export function nextWorkflowStatus(action: WorkflowAction, hasNextStep: boolean) { if (action === "reject") return "rejected" as const; if (action === "cancel") return "cancelled" as const; return hasNextStep ? "in_progress" as const : "approved" as const; }

export async function ensureDefaultWorkflow(organizationId: string, workflowType: string, createdByUserId: string, transaction?: DbTransaction) {
  const run = async (tx: DbTransaction) => {
    const [existing] = await tx.select().from(workflowDefinitions).where(and(eq(workflowDefinitions.organizationId, organizationId), eq(workflowDefinitions.workflowType, workflowType), eq(workflowDefinitions.active, true)));
    if (existing) return existing;
    const isPayroll = workflowType === "payroll";
    const name = workflowType === "leave" ? "Leave approval" : workflowType === "expense" ? "Expense approval" : workflowType === "payroll" ? "Payroll approval" : workflowType === "requisition" ? "Requisition approval" : "Attendance regularization approval";
    const [definition] = await tx.insert(workflowDefinitions).values({ organizationId, name, code: `${workflowType.toUpperCase()}_STANDARD`, workflowType, description: "Default sequential approval workflow", active: true, createdByUserId }).returning();
    const [version] = await tx.insert(workflowVersions).values({ organizationId, definitionId: definition.id, version: 1, active: true }).returning();
    await tx.insert(workflowSteps).values({
      organizationId,
      versionId: version.id,
      stepOrder: 1,
      name: isPayroll ? "Finance or Owner approval" : "Reporting manager",
      actorType: isPayroll ? "organization_role" : "reporting_manager",
      actorRoleKey: isPayroll ? "FINANCE_ADMIN" : null,
      mode: "sequential"
    });
    return definition;
  };
  return transaction ? run(transaction) : withTenantTransaction(organizationId, run);
}

async function resolveApprover(organizationId: string, employeeId: string, step: typeof workflowSteps.$inferSelect, requesterUserId?: string, transaction?: DbTransaction): Promise<{ userId: string; roleKey: string | null }> {
  const client = transaction ?? db;
  if (step.actorType === "specific_user" && step.actorUserId) return { userId: step.actorUserId, roleKey: null };
  if (step.actorType === "reporting_manager") { const [employee] = await client.select({ managerId: employees.reportingManagerId }).from(employees).where(and(eq(employees.id, employeeId), eq(employees.organizationId, organizationId))); if (!employee?.managerId) throw new AppError("PROVISIONING_FAILED", "Workflow requires a reporting manager, but none is configured.", 422); const [manager] = await client.select({ userId: employees.userId }).from(employees).where(and(eq(employees.id, employee.managerId), eq(employees.organizationId, organizationId))); if (!manager?.userId) throw new AppError("PROVISIONING_FAILED", "The reporting manager does not have an account.", 422); return { userId: manager.userId, roleKey: null }; }
  const roleKeys = step.actorType === "hr_admin"
    ? ["HR_ADMIN", "ORGANIZATION_OWNER", "ORG_ADMIN"]
    : step.actorRoleKey === "FINANCE_ADMIN" || step.actorRoleKey === "FINANCE_MANAGER"
    ? ["FINANCE_ADMIN", "FINANCE_MANAGER", "ORGANIZATION_OWNER", "ORG_ADMIN"]
    : step.actorRoleKey
    ? [step.actorRoleKey]
    : [];
  if (roleKeys.length) {
    const readActors = (tx: DbTransaction) =>
      tx.select({ userId: memberships.userId, roleKey: roles.key })
        .from(memberships)
        .innerJoin(roles, eq(memberships.roleId, roles.id))
        .where(and(eq(memberships.organizationId, organizationId), eq(memberships.status, "active"), inArray(roles.key, roleKeys)));
    const actors = transaction ? await readActors(transaction) : await withTenantTransaction(organizationId, readActors);
    if (actors.length) {
      actors.sort((a, b) => roleKeys.indexOf(a.roleKey) - roleKeys.indexOf(b.roleKey));
      const nonRequester = requesterUserId ? actors.find((a) => a.userId !== requesterUserId) : undefined;
      const chosen = nonRequester ?? actors[0];
      return { userId: chosen.userId, roleKey: chosen.roleKey };
    }
  }
  throw new AppError("PROVISIONING_FAILED", "No approver is configured for this workflow step.", 422);
}

export async function createWorkflowInstance(input: { organizationId: string; workflowType: string; entityType: string; entityId: string; subjectEmployeeId: string; submittedByUserId: string; transaction?: DbTransaction }) {
  const loadSetup = async (tx: DbTransaction) => {
    const [definition] = await tx.select().from(workflowDefinitions).where(and(eq(workflowDefinitions.organizationId, input.organizationId), eq(workflowDefinitions.workflowType, input.workflowType), eq(workflowDefinitions.active, true)));
    if (!definition) throw new AppError("PROVISIONING_FAILED", `No active ${input.workflowType} workflow is configured.`, 422);
    const [version] = await tx.select().from(workflowVersions).where(and(eq(workflowVersions.organizationId, input.organizationId), eq(workflowVersions.definitionId, definition.id), eq(workflowVersions.active, true)));
    if (!version) throw new AppError("PROVISIONING_FAILED", "Workflow has no active version.", 422);
    const [step] = await tx.select().from(workflowSteps).where(and(eq(workflowSteps.organizationId, input.organizationId), eq(workflowSteps.versionId, version.id))).orderBy(asc(workflowSteps.stepOrder));
    if (!step) throw new AppError("PROVISIONING_FAILED", "Workflow has no approval steps.", 422);
    return { version, step };
  };
  const { version, step } = input.transaction ? await loadSetup(input.transaction) : await withTenantTransaction(input.organizationId, loadSetup);
  const approver = await resolveApprover(input.organizationId, input.subjectEmployeeId, step, input.submittedByUserId, input.transaction);
  const allowSoleOwnerPayroll = input.entityType === "payroll_run" && approver.roleKey === "ORGANIZATION_OWNER";
  if (approver.userId === input.submittedByUserId && !allowSoleOwnerPayroll) throw new AppError("FORBIDDEN", "A requester cannot approve their own request.", 403);
  const approverUserId = approver.userId;
  const createInstance = async (tx: DbTransaction) => {
    const [instance] = await tx.insert(workflowInstances).values({ organizationId: input.organizationId, workflowVersionId: version.id, entityType: input.entityType, entityId: input.entityId, subjectEmployeeId: input.subjectEmployeeId, status: "in_progress", currentStepOrder: step.stepOrder, submittedByUserId: input.submittedByUserId }).returning();
    await tx.insert(approvalTasks).values({ organizationId: input.organizationId, workflowInstanceId: instance.id, workflowStepId: step.id, approverUserId });
    return instance;
  };
  if (input.transaction) {
    const result = await createInstance(input.transaction);
    await recordAuditInTransaction(input.transaction, { actorUserId: input.submittedByUserId, organizationId: input.organizationId, action: "approval_assigned", resource: "workflow_instance", resourceId: result.id, metadata: { workflowType: input.workflowType } });
    return result;
  }
  const result = await withTenantTransaction(input.organizationId, createInstance);
  await recordAudit({ actorUserId: input.submittedByUserId, organizationId: input.organizationId, action: "approval_assigned", resource: "workflow_instance", resourceId: result.id, metadata: { workflowType: input.workflowType } });
  return result;
}

export async function actOnApprovalTask(input: { organizationId: string; taskId: string; actorUserId: string; action: WorkflowAction; comment?: string; transaction?: DbTransaction }) {
  const run = async (tx: DbTransaction) => {
    const [task] = await tx.select().from(approvalTasks).where(and(eq(approvalTasks.id, input.taskId), eq(approvalTasks.organizationId, input.organizationId), eq(approvalTasks.approverUserId, input.actorUserId), eq(approvalTasks.status, "pending")));
    if (!task) throw new AppError("FORBIDDEN", "This approval task is not assigned to you or is no longer pending.", 403);
    const [instance] = await tx.select().from(workflowInstances).where(and(eq(workflowInstances.id, task.workflowInstanceId), eq(workflowInstances.organizationId, input.organizationId), eq(workflowInstances.status, "in_progress")));
    if (!instance) throw new AppError("NOT_FOUND", "Workflow instance is no longer actionable.", 404);
    const [step] = await tx.select().from(workflowSteps).where(and(eq(workflowSteps.id, task.workflowStepId), eq(workflowSteps.organizationId, input.organizationId)));
    if (!step) throw new AppError("NOT_FOUND", "Workflow step was not found.", 404);
    const nextSteps = await tx.select().from(workflowSteps).where(and(eq(workflowSteps.organizationId, input.organizationId), eq(workflowSteps.versionId, instance.workflowVersionId), eq(workflowSteps.stepOrder, step.stepOrder + 1)));
    const newStatus = nextWorkflowStatus(input.action, nextSteps.length > 0);
    await tx.update(approvalTasks).set({ status: input.action === "approve" ? "approved" : input.action === "reject" ? "rejected" : "cancelled", actedAt: new Date(), comments: input.comment }).where(eq(approvalTasks.id, task.id));
    await tx.insert(approvalHistory).values({ organizationId: input.organizationId, workflowInstanceId: instance.id, workflowStepId: step.id, taskId: task.id, actorUserId: input.actorUserId, action: input.action, comment: input.comment, previousStatus: instance.status, newStatus });
    if (newStatus === "in_progress" && nextSteps[0]) { const nextApprover = await resolveApprover(input.organizationId, instance.subjectEmployeeId, nextSteps[0], instance.submittedByUserId, tx); await tx.update(workflowInstances).set({ currentStepOrder: nextSteps[0].stepOrder, updatedAt: new Date() }).where(eq(workflowInstances.id, instance.id)); await tx.insert(approvalTasks).values({ organizationId: input.organizationId, workflowInstanceId: instance.id, workflowStepId: nextSteps[0].id, approverUserId: nextApprover.userId }); } else await tx.update(workflowInstances).set({ status: newStatus, updatedAt: new Date() }).where(eq(workflowInstances.id, instance.id));
    return { instanceId: instance.id, entityType: instance.entityType, entityId: instance.entityId, status: newStatus };
  };
  return input.transaction ? run(input.transaction) : withTenantTransaction(input.organizationId, run);
}
