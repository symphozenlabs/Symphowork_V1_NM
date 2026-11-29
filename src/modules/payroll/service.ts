import { and, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db, withTenantTransaction, withTenantUserTransaction, type DbTransaction } from "@/db/client";
import { approvalTasks, attendanceRecords, employeePayrollProfiles, employeeSalaryAssignments, employees, holidays, memberships, payrollAdjustments, payrollCalculationSnapshots, payrollLineItems, payrollPayslips, payrollPeriods, payrollRunEmployees, payrollRuns, payrollStatutoryConfigurations, payrollTaxConfigurations, roles, salaryComponents, salaryStructureComponents, salaryStructures, workingDays } from "@/db/schema";
import { recordAudit, recordAuditInTransaction } from "@/lib/audit";
import { AppError } from "@/lib/errors";
import { authorize, authorizeAny } from "@/modules/tenancy/authorization";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { canGenerateForEmployeeRole, requirePayrollManagementRole, requirePayrollOrganizationAdmin } from "./access";
import { calculatePayroll, PAYROLL_CALCULATION_VERSION, type PayrollAdjustment, type PayrollComponent, type StatutoryInputs } from "./calculator";
import { createWorkflowInstance, ensureDefaultWorkflow } from "@/modules/workflows/service";
import { notifyUsers } from "@/modules/notifications/service";
import { getOrEnsureEmployeeForUser, isOrganizationOwnerEmployee, requireLinkedEmployee } from "@/modules/employees/service";

function periodDates(month: number, year: number) {
  if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2000 || year > 2200) throw new AppError("VALIDATION_ERROR", "A valid payroll month and year are required.", 400);
  const start = `${year}-${String(month).padStart(2, "0")}-01`;
  const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { start, end };
}

function daysBetween(start: string, end: string) {
  const dates: string[] = [];
  for (const cursor = new Date(`${start}T00:00:00Z`); cursor <= new Date(`${end}T00:00:00Z`); cursor.setUTCDate(cursor.getUTCDate() + 1)) dates.push(cursor.toISOString().slice(0, 10));
  return dates;
}

export function calculateLeaveDaysInPeriod(
  startDate: string,
  endDate: string,
  periodStart: string,
  periodEnd: string,
  workingDateSet: Set<string>
): number {
  const overlapStart = startDate > periodStart ? startDate : periodStart;
  const overlapEnd = endDate < periodEnd ? endDate : periodEnd;
  if (overlapStart > overlapEnd) return 0;
  const dates = daysBetween(overlapStart, overlapEnd);
  if (workingDateSet.size === 0) return dates.length;
  return dates.filter((d) => workingDateSet.has(d)).length;
}

export function assertEmployeePaymentTransition(runStatus: string, paymentStatus: string): void {
  if (!["finalized", "locked"].includes(runStatus)) throw new AppError("VALIDATION_ERROR", "Only finalized payroll can be marked Paid.", 409);
  if (paymentStatus !== "unpaid") throw new AppError("VALIDATION_ERROR", "This employee has already been marked Paid.", 409);
}

export function hasValidRegularizedPunchWindow(actualFirstIn: Date | string | null, actualLastOut: Date | string | null): boolean {
  if (!actualFirstIn || !actualLastOut) return false;
  const firstIn = new Date(actualFirstIn).getTime();
  const lastOut = new Date(actualLastOut).getTime();
  return Number.isFinite(firstIn) && Number.isFinite(lastOut) && lastOut > firstIn;
}

function parseConfig(value: string | null | undefined): Record<string, unknown> {
  try { return value ? JSON.parse(value) as Record<string, unknown> : {}; } catch { return {}; }
}
function numberConfig(config: Record<string, unknown>, key: string, fallback: number | undefined = 0) { return typeof config[key] === "number" ? config[key] as number : fallback; }

async function payrollManager(organizationId: string, userId: string) {
  const context = await resolveTenantContext(organizationId);
  if (context.user.id !== userId) throw new AppError("FORBIDDEN", "Payroll actor does not match the authenticated user.", 403);
  requirePayrollManagementRole(context);
  return context;
}

async function payrollOrganizationAdmin(organizationId: string, userId: string) {
  const context = await resolveTenantContext(organizationId);
  if (context.user.id !== userId) throw new AppError("FORBIDDEN", "Payroll actor does not match the authenticated user.", 403);
  requirePayrollOrganizationAdmin(context);
  return context;
}

export async function getEmployeeRoleKeys(organizationId: string, userIds: string[], transaction?: DbTransaction) {
  if (!userIds.length) return new Map<string, string>();
  const read = (tx: DbTransaction) => tx.select({ userId: memberships.userId, roleKey: roles.key })
    .from(memberships)
    .innerJoin(roles, eq(memberships.roleId, roles.id))
    .where(and(eq(memberships.organizationId, organizationId), eq(memberships.status, "active"), inArray(memberships.userId, userIds)));
  const rows = transaction ? await read(transaction) : await withTenantTransaction(organizationId, read);
  return new Map(rows.map((row) => [row.userId, row.roleKey]));
}

export async function createPayrollPeriod(input: { organizationId: string; userId: string; month: number; year: number; prorationBasis: "calendar_days" | "working_days" }) {
  await payrollManager(input.organizationId, input.userId);
  if (!input.prorationBasis || !["calendar_days", "working_days"].includes(input.prorationBasis)) throw new AppError("VALIDATION_ERROR", "Choose an approved salary proration basis for this payroll period.", 400);
  const dates = periodDates(input.month, input.year);
  const period = await withTenantTransaction(input.organizationId, async (tx) => {
    const [created] = await tx.insert(payrollPeriods).values({ organizationId: input.organizationId, month: input.month, year: input.year, periodStart: dates.start, periodEnd: dates.end, prorationBasis: input.prorationBasis, status: "open" }).onConflictDoNothing().returning();
    if (created) await recordAuditInTransaction(tx, { actorUserId: input.userId, organizationId: input.organizationId, action: "payroll_period_created", resource: "payroll_period", resourceId: created.id, metadata: { month: input.month, year: input.year } });
    return created;
  });
  if (!period) throw new AppError("VALIDATION_ERROR", "A payroll period already exists for this month.", 409);
  return period;
}

export async function listPayrollRuns(input: { organizationId: string; userId: string }) {
  await payrollManager(input.organizationId, input.userId);
  return withTenantTransaction(input.organizationId, async (tx) => {
    const runs = await tx.select().from(payrollRuns).where(eq(payrollRuns.organizationId, input.organizationId)).orderBy(desc(payrollRuns.createdAt));
    const visibleRuns = [];
    for (const run of runs) {
      const runEmployees = await tx.select({ id: payrollRunEmployees.id, employeeId: payrollRunEmployees.employeeId, paymentStatus: payrollRunEmployees.paymentStatus }).from(payrollRunEmployees)
        .where(and(eq(payrollRunEmployees.organizationId, input.organizationId), eq(payrollRunEmployees.runId, run.id)));
      const visibleRunEmployees = runEmployees;
      const snapshots = visibleRunEmployees.length
        ? await tx.select({ grossEarnings: payrollCalculationSnapshots.grossEarnings, totalDeductions: payrollCalculationSnapshots.totalDeductions, netSalary: payrollCalculationSnapshots.netSalary, employerContributions: payrollCalculationSnapshots.employerContributions })
          .from(payrollCalculationSnapshots)
          .where(and(eq(payrollCalculationSnapshots.organizationId, input.organizationId), inArray(payrollCalculationSnapshots.runEmployeeId, visibleRunEmployees.map((row) => row.id))))
        : [];
      visibleRuns.push({
        ...run,
        employeeCount: visibleRunEmployees.length,
        pendingPaymentCount: ["finalized", "locked"].includes(run.status) ? visibleRunEmployees.filter((row) => row.paymentStatus === "unpaid").length : 0,
        grossTotal: snapshots.reduce((total, row) => total + row.grossEarnings, 0),
        deductionTotal: snapshots.reduce((total, row) => total + row.totalDeductions, 0),
        netTotal: snapshots.reduce((total, row) => total + row.netSalary, 0),
        employerContributionTotal: snapshots.reduce((total, row) => total + row.employerContributions, 0),
      });
    }
    return visibleRuns;
  });
}

export async function assignSalaryStructure(input: { organizationId: string; userId: string; employeeId: string; structureId: string; effectiveFrom: string; effectiveTo?: string; revisionReason?: string; notes?: string }) {
  await payrollManager(input.organizationId, input.userId);
  await authorize({ organizationId: input.organizationId, permission: "payroll.configure" });
  const effectiveFrom = input.effectiveFrom?.trim() ?? "";
  const effectiveTo = input.effectiveTo?.trim() || null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) || Number.isNaN(Date.parse(`${effectiveFrom}T00:00:00Z`))) {
    throw new AppError("VALIDATION_ERROR", "Enter a valid salary assignment start date.", 400);
  }
  if (effectiveTo && (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveTo) || Number.isNaN(Date.parse(`${effectiveTo}T00:00:00Z`)))) {
    throw new AppError("VALIDATION_ERROR", "Enter a valid salary assignment end date or leave it blank.", 400);
  }
  if (effectiveTo && effectiveTo < effectiveFrom) throw new AppError("VALIDATION_ERROR", "The salary assignment end date must be on or after the start date.", 400);
  const assignment = await withTenantTransaction(input.organizationId, async (tx) => {
    const [[employee], [structure]] = await Promise.all([
      tx.select().from(employees).where(and(eq(employees.id, input.employeeId), eq(employees.organizationId, input.organizationId))),
      tx.select().from(salaryStructures).where(and(eq(salaryStructures.id, input.structureId), eq(salaryStructures.organizationId, input.organizationId))),
    ]);
    if (!employee || !structure) throw new AppError("NOT_FOUND", "Employee or salary structure was not found.", 404);
    if (structure.status !== "active") throw new AppError("VALIDATION_ERROR", `Activate salary structure "${structure.name}" before assigning it to an employee.`, 422);
    if (await isOrganizationOwnerEmployee(input.organizationId, employee.id, tx)) {
      const [profile] = await tx.select({ id: employeePayrollProfiles.id }).from(employeePayrollProfiles)
        .where(and(eq(employeePayrollProfiles.organizationId, input.organizationId), eq(employeePayrollProfiles.employeeId, employee.id), eq(employeePayrollProfiles.status, "eligible")));
      if (!profile) throw new AppError("NOT_FOUND", "Employee or salary structure was not found.", 404);
    }
    const existing = await tx.select().from(employeeSalaryAssignments).where(and(eq(employeeSalaryAssignments.organizationId, input.organizationId), eq(employeeSalaryAssignments.employeeId, input.employeeId)));
    const overlaps = existing.some((row) => row.effectiveFrom <= (effectiveTo ?? "9999-12-31") && (row.effectiveTo ?? "9999-12-31") >= effectiveFrom);
    if (overlaps) throw new AppError("VALIDATION_ERROR", "Salary assignment dates cannot overlap.", 409);
    const [created] = await tx.insert(employeeSalaryAssignments).values({ organizationId: input.organizationId, employeeId: input.employeeId, structureId: input.structureId, effectiveFrom, effectiveTo, revisionReason: input.revisionReason?.trim() || null, notes: input.notes?.trim() || null, createdByUserId: input.userId }).returning();
    await recordAuditInTransaction(tx, { actorUserId: input.userId, organizationId: input.organizationId, action: "salary_assignment_created", resource: "employee_salary_assignment", resourceId: created.id, metadata: { employeeId: input.employeeId, structureId: input.structureId } });
    return created;
  });
  return assignment;
}

async function statutoryInputs(tx: DbTransaction, organizationId: string, periodStart: string, profile: typeof employeePayrollProfiles.$inferSelect): Promise<StatutoryInputs> {
  const configs = await tx.select().from(payrollStatutoryConfigurations).where(and(eq(payrollStatutoryConfigurations.organizationId, organizationId), eq(payrollStatutoryConfigurations.active, true), lte(payrollStatutoryConfigurations.effectiveFrom, periodStart), or(isNull(payrollStatutoryConfigurations.effectiveTo), gte(payrollStatutoryConfigurations.effectiveTo, periodStart))));
  const byCode = new Map(configs.map((config) => [config.code, parseConfig(config.configuration)]));
  const pf = byCode.get("PF"); const esi = byCode.get("ESI"); const pt = byCode.get("PT");
  const tax = await tx.select().from(payrollTaxConfigurations).where(and(eq(payrollTaxConfigurations.organizationId, organizationId), eq(payrollTaxConfigurations.regime, profile.taxRegime), eq(payrollTaxConfigurations.active, true), lte(payrollTaxConfigurations.effectiveFrom, periodStart), or(isNull(payrollTaxConfigurations.effectiveTo), gte(payrollTaxConfigurations.effectiveTo, periodStart)))).orderBy(desc(payrollTaxConfigurations.effectiveFrom));
  const taxConfig = parseConfig(tax[0]?.configuration);
  return { pf: { applicable: profile.pfApplicable && !!pf, employeeRate: numberConfig(pf ?? {}, "employeeRate"), employerRate: numberConfig(pf ?? {}, "employerRate"), wageCeiling: numberConfig(pf ?? {}, "wageCeiling", undefined) }, esi: { applicable: profile.esiApplicable && !!esi, employeeRate: numberConfig(esi ?? {}, "employeeRate"), employerRate: numberConfig(esi ?? {}, "employerRate"), wageCeiling: numberConfig(esi ?? {}, "wageCeiling", undefined) }, professionalTax: { applicable: profile.professionalTaxApplicable && !!pt, amount: numberConfig(pt ?? {}, "amount") }, tds: { applicable: profile.tdsApplicable && !!tax[0], amount: numberConfig(taxConfig, "monthlyAmount") } };
}

export async function calculatePayrollRun(input: { organizationId: string; userId: string; periodId: string }) {
  const actor = await payrollManager(input.organizationId, input.userId);
  await authorize({ organizationId: input.organizationId, permission: "payroll.calculate" });
  return withTenantTransaction(input.organizationId, async (tx) => {
  const [period] = await tx.select().from(payrollPeriods).where(and(eq(payrollPeriods.id, input.periodId), eq(payrollPeriods.organizationId, input.organizationId)));
  if (!period) throw new AppError("NOT_FOUND", "Payroll period was not found.", 404);
  if (["finalized", "locked"].includes(period.status)) throw new AppError("VALIDATION_ERROR", "A finalized payroll period cannot be recalculated.", 409);
  const profiles = await tx.select().from(employeePayrollProfiles).where(and(eq(employeePayrollProfiles.organizationId, input.organizationId), eq(employeePayrollProfiles.status, "eligible")));
  if (!profiles.length) throw new AppError("VALIDATION_ERROR", "No eligible employees are configured for this payroll period.", 422);
  const employeeRows = await tx.select().from(employees).where(and(eq(employees.organizationId, input.organizationId), inArray(employees.id, profiles.map((profile) => profile.employeeId)), inArray(employees.status, ["active", "probation", "confirmed", "notice_period"])));
  const payrollEmployeeRows = employeeRows;
  if (!payrollEmployeeRows.length) throw new AppError("VALIDATION_ERROR", "No eligible employees are configured for this payroll period.", 422);
  const employeeRoles = await getEmployeeRoleKeys(input.organizationId, payrollEmployeeRows.flatMap((employee) => employee.userId ? [employee.userId] : []), tx);
  const eligibleEmployeeRows = payrollEmployeeRows.filter((employee) => canGenerateForEmployeeRole(
    actor.role.key,
    employee.userId ? employeeRoles.get(employee.userId) ?? null : null,
    employee.userId === input.userId
  ));
  if (!eligibleEmployeeRows.length) throw new AppError("FORBIDDEN", "No employees in this period are eligible for payroll generation under your role.", 403);
  const workingDayRows = await tx.select().from(workingDays).where(eq(workingDays.organizationId, input.organizationId));
  const workingDaySet = new Set(workingDayRows.filter((row) => row.isWorkingDay).map((row) => row.dayOfWeek));
  if (workingDaySet.size === 0) throw new AppError("VALIDATION_ERROR", "Configure at least one organization working day before calculating payroll. Weekends cannot be inferred safely.", 422);
  if (!period.prorationBasis) throw new AppError("VALIDATION_ERROR", "This payroll period has no approved proration basis. Configure the period policy before calculation.", 422);
  const holidayRows = await tx.select().from(holidays).where(and(eq(holidays.organizationId, input.organizationId), gte(holidays.holidayDate, period.periodStart), lte(holidays.holidayDate, period.periodEnd), eq(holidays.status, "active")));
  const holidaySet = new Set(holidayRows.map((row) => row.holidayDate));
  const allDates = daysBetween(period.periodStart, period.periodEnd);
  const workingDates = allDates.filter((date) => workingDaySet.has(new Date(`${date}T00:00:00Z`).getUTCDay()) && !holidaySet.has(date));
  const existingRuns = await tx.select().from(payrollRuns).where(and(eq(payrollRuns.organizationId, input.organizationId), eq(payrollRuns.periodId, period.id), inArray(payrollRuns.status, ["processing", "under_review", "approved", "finalized", "locked"])));
  if (existingRuns.length) throw new AppError("VALIDATION_ERROR", "An active payroll run already exists for this period.", 409);
  const runNumber = `RUN-${period.year}-${String(period.month).padStart(2, "0")}-${Date.now()}`;
  const [run] = await tx.insert(payrollRuns).values({ organizationId: input.organizationId, periodId: period.id, runNumber, status: "processing", createdByUserId: input.userId }).returning();
  let grossTotal = 0, deductionTotal = 0, netTotal = 0, employerTotal = 0, warningCount = 0;
  try {
    for (const employee of eligibleEmployeeRows) {
      const profile = profiles.find((row) => row.employeeId === employee.id)!;
      if (!employee.joiningDate) throw new AppError("VALIDATION_ERROR", `Employee ${employee.employeeId} has no date of joining; payroll history cannot be calculated safely.`, 422);
      if (employee.joiningDate > period.periodEnd) continue;
      const employeeWorkingDates = workingDates.filter((date) => date >= employee.joiningDate!);
      const employeeCalendarDates = allDates.filter((date) => date >= employee.joiningDate!);
      const assignments = await tx.select().from(employeeSalaryAssignments).where(and(eq(employeeSalaryAssignments.organizationId, input.organizationId), eq(employeeSalaryAssignments.employeeId, employee.id), lte(employeeSalaryAssignments.effectiveFrom, period.periodEnd), or(isNull(employeeSalaryAssignments.effectiveTo), gte(employeeSalaryAssignments.effectiveTo, period.periodStart)))).orderBy(desc(employeeSalaryAssignments.effectiveFrom));
      const assignment = assignments[0];
      if (!assignment) continue;
      const [structure] = await tx.select().from(salaryStructures).where(and(eq(salaryStructures.id, assignment.structureId), eq(salaryStructures.organizationId, input.organizationId)));
      if (!structure) continue;
      if (structure.status !== "active") throw new AppError("VALIDATION_ERROR", `Salary structure "${structure.name}" assigned to employee ${employee.employeeId} is ${structure.status} and must be active before payroll calculation.`, 422);
      const componentRows = await tx.select({ link: salaryStructureComponents, component: salaryComponents }).from(salaryStructureComponents).innerJoin(salaryComponents, eq(salaryStructureComponents.componentId, salaryComponents.id)).where(and(eq(salaryStructureComponents.organizationId, input.organizationId), eq(salaryStructureComponents.structureId, structure.id), eq(salaryComponents.active, true))).orderBy(salaryStructureComponents.displayOrder);
      if (componentRows.length === 0) throw new AppError("VALIDATION_ERROR", `Salary structure "${structure.name}" for employee ${employee.employeeId} has no active salary components configured.`, 422);
      const components: PayrollComponent[] = componentRows.map(({ link, component }) => ({ code: component.code, name: component.name, type: component.type, method: component.calculationMethod, fixedAmount: link.fixedAmount ?? undefined, percentage: link.percentage ?? undefined, baseCode: link.formulaReference ?? undefined, taxable: component.taxable, proratable: component.proratable, statutory: component.statutory }));
      const attendance = await tx.select().from(attendanceRecords).where(and(eq(attendanceRecords.organizationId, input.organizationId), eq(attendanceRecords.employeeId, employee.id), gte(attendanceRecords.attendanceDate, period.periodStart), lte(attendanceRecords.attendanceDate, period.periodEnd)));
      const employeeWorkingDateSet = new Set(employeeWorkingDates);
      const periodAttendance = attendance.filter((row) => employeeWorkingDateSet.has(row.attendanceDate));
      const ambiguousAttendance = periodAttendance.find((row) => ["half_day", "missing_punch", "scheduled", "regularization_pending"].includes(row.status));
      if (ambiguousAttendance) throw new AppError("VALIDATION_ERROR", `Attendance for employee ${employee.employeeId} on ${ambiguousAttendance.attendanceDate} requires an approved payroll policy for status '${ambiguousAttendance.status}'.`, 422);
      const invalidRegularization = periodAttendance.find((row) => row.status === "regularized" && !hasValidRegularizedPunchWindow(row.actualFirstIn, row.actualLastOut));
      if (invalidRegularization) throw new AppError("VALIDATION_ERROR", `Approved attendance regularization for employee ${employee.employeeId} on ${invalidRegularization.attendanceDate} has missing or invalid punch times.`, 422);
      const presentStatuses = new Set(["present", "late", "early_departure", "late_and_early", "work_from_home", "regularized"]);
      const presentDays = new Set(periodAttendance.filter((row) => presentStatuses.has(row.status)).map((row) => row.attendanceDate)).size;
      const absentDays = new Set(periodAttendance.filter((row) => row.status === "absent").map((row) => row.attendanceDate)).size;
      const paidLeaveDays = 0;
      const unpaidLeaveDays = 0;
      const lopDays = Math.min(employeeWorkingDates.length, absentDays);
      const adjustments = await tx.select().from(payrollAdjustments).where(and(eq(payrollAdjustments.organizationId, input.organizationId), eq(payrollAdjustments.periodId, period.id), eq(payrollAdjustments.employeeId, employee.id), eq(payrollAdjustments.status, "approved"))).then((rows) => rows.map((row): PayrollAdjustment => ({ type: ["recovery", "advance_recovery", "manual_deduction"].includes(row.type) ? "deduction" : "earning", code: `ADJ_${row.type.toUpperCase()}`, name: row.reason, amount: row.amount })));
      const statutory = await statutoryInputs(tx, input.organizationId, period.periodStart, profile);
      const result = calculatePayroll({ periodStart: period.periodStart, periodEnd: period.periodEnd, calendarDays: allDates.length, workingDays: workingDates.length, eligibleCalendarDays: employeeCalendarDates.length, eligibleWorkingDays: employeeWorkingDates.length, paidLeaveDays, unpaidLeaveDays, absentDays, lopDays, prorationBasis: period.prorationBasis, components, adjustments, statutory });
      const arrears = adjustments.filter((row) => row.code === "ADJ_ARREARS").reduce((sum, row) => sum + row.amount, 0);
      const inputSnapshot = { employeeId: employee.id, assignmentId: assignment.id, salaryStructureName: structure.name, joiningDate: employee.joiningDate, attendanceCount: attendance.length, workingDays: employeeWorkingDates.length, presentDays, paidLeaveDays, unpaidLeaveDays, absentDays, lopDays, prorationBasis: period.prorationBasis };
      const [runEmployee] = await tx.insert(payrollRunEmployees).values({ organizationId: input.organizationId, runId: run.id, employeeId: employee.id, status: "calculated" }).returning();
      const [snapshot] = await tx.insert(payrollCalculationSnapshots).values({ organizationId: input.organizationId, runEmployeeId: runEmployee.id, employeeId: employee.id, calculationVersion: PAYROLL_CALCULATION_VERSION, inputSnapshot: JSON.stringify(inputSnapshot), resultSnapshot: JSON.stringify(result), payableDays: result.payableDays, workingDays: employeeWorkingDates.length, presentDays, arrears, lopDays: result.lopDays, grossEarnings: result.grossEarnings, totalDeductions: result.totalDeductions, netSalary: result.netSalary, employerContributions: result.employerContributions }).returning();
      await tx.insert(payrollLineItems).values(result.lines.map((line) => ({ organizationId: input.organizationId, snapshotId: snapshot.id, code: line.code, name: line.name, type: line.type, amount: line.amount, taxable: line.taxable, statutoryConfigurationSnapshot: line.statutory ? JSON.stringify(statutory) : undefined })));
      grossTotal += result.grossEarnings; deductionTotal += result.totalDeductions; netTotal += result.netSalary; employerTotal += result.employerContributions; warningCount += result.warnings.length;
    }
    const [firstRunEmployee] = await tx.select().from(payrollRunEmployees).where(and(eq(payrollRunEmployees.organizationId, input.organizationId), eq(payrollRunEmployees.runId, run.id))).orderBy(payrollRunEmployees.createdAt);
    if (!firstRunEmployee) throw new AppError("VALIDATION_ERROR", "No employees could be calculated because salary assignments are missing.", 422);
    await ensureDefaultWorkflow(input.organizationId, "payroll", input.userId, tx);
    const workflow = await createWorkflowInstance({ organizationId: input.organizationId, workflowType: "payroll", entityType: "payroll_run", entityId: run.id, subjectEmployeeId: firstRunEmployee.employeeId, submittedByUserId: input.userId, transaction: tx });
    const tasks = await tx.select().from(approvalTasks).where(and(eq(approvalTasks.organizationId, input.organizationId), eq(approvalTasks.workflowInstanceId, workflow.id)));
    await notifyUsers({ organizationId: input.organizationId, recipientUserIds: tasks.map((task) => task.approverUserId), category: "approvals", type: "payroll.submitted", title: "Payroll approval required", message: `${run.runNumber} is ready for payroll review.`, entityType: "payroll_run", entityId: run.id, actionUrl: "/app/approvals", idempotencyKey: `payroll.submitted:${run.id}`, transaction: tx });
    const [updated] = await tx.update(payrollRuns).set({
      workflowInstanceId: workflow.id,
      status: "under_review",
      calculatedAt: new Date(),
      employeeCount: await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(payrollRunEmployees)
        .where(and(eq(payrollRunEmployees.organizationId, input.organizationId), eq(payrollRunEmployees.runId, run.id)))
        .then(([r]) => Number(r?.count ?? 0)),
      grossTotal,
      deductionTotal,
      netTotal,
      employerContributionTotal: employerTotal,
      warningCount,
      updatedAt: new Date(),
    }).where(and(eq(payrollRuns.id, run.id), eq(payrollRuns.organizationId, input.organizationId))).returning();
    await tx.update(payrollPeriods).set({ status: "under_review", updatedAt: new Date() }).where(and(eq(payrollPeriods.id, period.id), eq(payrollPeriods.organizationId, input.organizationId)));
    await recordAuditInTransaction(tx, { actorUserId: input.userId, organizationId: input.organizationId, action: "payroll_run_calculated", resource: "payroll_run", resourceId: run.id, metadata: { warningCount } });
    return updated;
  } catch (error) { await tx.update(payrollRuns).set({ status: "failed", updatedAt: new Date() }).where(and(eq(payrollRuns.id, run.id), eq(payrollRuns.organizationId, input.organizationId))); throw error; }
  });
}

export async function finalizePayrollRun(input: { organizationId: string; userId: string; runId: string }) {
  const actor = await payrollManager(input.organizationId, input.userId);
  await authorize({ organizationId: input.organizationId, permission: "payroll.finalize" });
  return withTenantTransaction(input.organizationId, async (tx) => {
  const [run] = await tx.select().from(payrollRuns).where(and(eq(payrollRuns.id, input.runId), eq(payrollRuns.organizationId, input.organizationId)));
  if (!run || run.status !== "approved") throw new AppError("VALIDATION_ERROR", "Only an approved payroll run can be finalized.", 409);
  const [period] = await tx.select().from(payrollPeriods).where(and(eq(payrollPeriods.id, run.periodId), eq(payrollPeriods.organizationId, input.organizationId)));
  if (!period) throw new AppError("NOT_FOUND", "Payroll period was not found.", 404);
  const runEmployees = await tx.select().from(payrollRunEmployees).where(and(eq(payrollRunEmployees.organizationId, input.organizationId), eq(payrollRunEmployees.runId, run.id)));
  if (runEmployees.length > 0) {
    const runEmployeeIds = runEmployees.map((r) => r.id);
    const employeeIds = runEmployees.map((r) => r.employeeId);
    const [snapshots, employeeRows] = await Promise.all([
      tx.select().from(payrollCalculationSnapshots).where(and(eq(payrollCalculationSnapshots.organizationId, input.organizationId), inArray(payrollCalculationSnapshots.runEmployeeId, runEmployeeIds))),
      tx.select().from(employees).where(and(eq(employees.organizationId, input.organizationId), inArray(employees.id, employeeIds))),
    ]);
    const employeeById = new Map(employeeRows.map((e) => [e.id, e]));
    const roleKeys = await getEmployeeRoleKeys(input.organizationId, employeeRows.flatMap((employee) => employee.userId ? [employee.userId] : []), tx);
    for (const runEmployee of runEmployees) {
      const employee = employeeById.get(runEmployee.employeeId);
      if (!employee) continue;
      if (!canGenerateForEmployeeRole(actor.role!.key, employee.userId ? roleKeys.get(employee.userId) ?? null : null, employee.userId === actor.user.id)) {
        throw new AppError("FORBIDDEN", "This payroll run includes an employee whose payslip you are not allowed to generate. Ask an ORG_ADMIN to handle this run.", 403);
      }
    }
    const snapshotByRunEmployeeId = new Map(snapshots.map((s) => [s.runEmployeeId, s]));

    const snapshotIdsToFreeze: string[] = [];
    const payslipValues: Array<{
      organizationId: string;
      runEmployeeId: string;
      employeeId: string;
      payslipNumber: string;
      employeeName: string;
      phone: string | null;
      officialEmail: string | null;
      joiningDate: string | null;
      snapshotId: string;
    }> = [];

    for (const runEmployee of runEmployees) {
      const snapshot = snapshotByRunEmployeeId.get(runEmployee.id);
      const employee = employeeById.get(runEmployee.employeeId);
      if (!snapshot || !employee) continue;
      snapshotIdsToFreeze.push(snapshot.id);
      payslipValues.push({
        organizationId: input.organizationId,
        runEmployeeId: runEmployee.id,
        employeeId: employee.id,
        payslipNumber: `PSL-${period.year}-${String(period.month).padStart(2, "0")}-${employee.employeeId}`,
        employeeName: employee.displayName,
        phone: employee.phone,
        officialEmail: employee.workEmail,
        joiningDate: employee.joiningDate,
        snapshotId: snapshot.id,
      });
    }

    if (snapshotIdsToFreeze.length > 0) {
      await tx.update(payrollCalculationSnapshots).set({ frozenAt: new Date() }).where(and(eq(payrollCalculationSnapshots.organizationId, input.organizationId), inArray(payrollCalculationSnapshots.id, snapshotIdsToFreeze)));
    }
    if (payslipValues.length > 0) {
      await tx.insert(payrollPayslips).values(payslipValues).onConflictDoNothing();
    }
  }
  const [finalized] = await tx.update(payrollRuns).set({ status: "finalized", finalizedAt: new Date(), updatedAt: new Date() }).where(and(eq(payrollRuns.id, run.id), eq(payrollRuns.organizationId, input.organizationId))).returning();
  await tx.update(payrollPeriods).set({ status: "finalized", updatedAt: new Date() }).where(and(eq(payrollPeriods.id, period.id), eq(payrollPeriods.organizationId, input.organizationId)));
  await recordAuditInTransaction(tx, { actorUserId: input.userId, organizationId: input.organizationId, action: "payroll_run_finalized", resource: "payroll_run", resourceId: run.id });
  return finalized;
  });
}

export async function listEmployeePayslips(input: { organizationId: string; userId: string }) {
  await authorize({ organizationId: input.organizationId, permission: "payslip.view" });
  return withTenantUserTransaction(input.organizationId, input.userId, async (tx) => {
    const employee = await requireLinkedEmployee(input.organizationId, input.userId, tx);
    if (await isOrganizationOwnerEmployee(input.organizationId, employee.id, tx)) throw new AppError("FORBIDDEN", "Organization Owner accounts cannot use staff payslip self-service.", 403);
    const rows = await tx
      .select({
        payslip: payrollPayslips,
        run: payrollRuns,
        period: payrollPeriods,
        snapshot: payrollCalculationSnapshots,
      })
      .from(payrollPayslips)
      .innerJoin(payrollRunEmployees, eq(payrollPayslips.runEmployeeId, payrollRunEmployees.id))
      .innerJoin(payrollRuns, eq(payrollRunEmployees.runId, payrollRuns.id))
      .innerJoin(payrollPeriods, eq(payrollRuns.periodId, payrollPeriods.id))
      .innerJoin(payrollCalculationSnapshots, eq(payrollPayslips.snapshotId, payrollCalculationSnapshots.id))
      .where(
        and(
          eq(payrollPayslips.organizationId, input.organizationId),
          eq(payrollPayslips.employeeId, employee.id),
          eq(payrollRunEmployees.paymentStatus, "paid"),
          inArray(payrollRuns.status, ["finalized", "locked"])
        )
      )
      .orderBy(desc(payrollPayslips.generatedAt));

    const snapshotIds = rows.map((r) => r.snapshot.id);
    const lineItems =
      snapshotIds.length > 0
        ? await tx
            .select()
            .from(payrollLineItems)
            .where(and(eq(payrollLineItems.organizationId, input.organizationId), inArray(payrollLineItems.snapshotId, snapshotIds)))
        : [];

    const lineItemsBySnapshot = new Map<string, typeof lineItems>();
    for (const item of lineItems) {
      const list = lineItemsBySnapshot.get(item.snapshotId) ?? [];
      list.push(item);
      lineItemsBySnapshot.set(item.snapshotId, list);
    }

    return rows.map((row) => ({
      ...row,
      employee: {
        displayName: row.payslip.employeeName ?? employee.displayName,
        employeeId: employee.employeeId,
        phone: row.payslip.phone,
        officialEmail: row.payslip.officialEmail,
        joiningDate: row.payslip.joiningDate,
      },
      lineItems: lineItemsBySnapshot.get(row.snapshot.id) ?? [],
    }));
  });
}

export async function markPayrollEmployeePaid(input: {
  organizationId: string;
  userId: string;
  runId: string;
  employeeId: string;
  paymentReference: string;
  paymentDate: string;
}) {
  await payrollOrganizationAdmin(input.organizationId, input.userId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.paymentDate) || Number.isNaN(Date.parse(`${input.paymentDate}T00:00:00Z`))) {
    throw new AppError("VALIDATION_ERROR", "A valid payment date is required.", 400);
  }
  const reference = input.paymentReference?.trim() ?? "";
  if (reference.length > 180) throw new AppError("VALIDATION_ERROR", "Payment reference must be 180 characters or fewer.", 400);

  return withTenantTransaction(input.organizationId, async (tx) => {
    const [row] = await tx.select({ runEmployee: payrollRunEmployees, run: payrollRuns, period: payrollPeriods })
      .from(payrollRunEmployees)
      .innerJoin(payrollRuns, eq(payrollRunEmployees.runId, payrollRuns.id))
      .innerJoin(payrollPeriods, eq(payrollRuns.periodId, payrollPeriods.id))
      .where(and(
        eq(payrollRunEmployees.organizationId, input.organizationId),
        eq(payrollRunEmployees.runId, input.runId),
        eq(payrollRunEmployees.employeeId, input.employeeId),
        eq(payrollRuns.organizationId, input.organizationId)
      )).for("update");
    if (!row) throw new AppError("NOT_FOUND", "Employee payroll row was not found in this organization.", 404);
    assertEmployeePaymentTransition(row.run.status, row.runEmployee.paymentStatus);
    const [updated] = await tx.update(payrollRunEmployees).set({
      paymentStatus: "paid",
      paymentDate: input.paymentDate,
      paymentReference: reference || null,
      markedPaidByUserId: input.userId,
      updatedAt: new Date(),
    }).where(and(eq(payrollRunEmployees.id, row.runEmployee.id), eq(payrollRunEmployees.paymentStatus, "unpaid"))).returning();
    if (!updated) throw new AppError("VALIDATION_ERROR", "This employee payment was already changed.", 409);
    await recordAuditInTransaction(tx, {
      actorUserId: input.userId,
      organizationId: input.organizationId,
      action: "payroll_employee_payment_recorded",
      resource: "payroll_run_employee",
      resourceId: row.runEmployee.id,
      metadata: { employeeId: input.employeeId, runId: input.runId, periodId: row.period.id, paymentDate: input.paymentDate, paymentReference: reference || undefined },
    });
    return updated;
  });
}

export async function getPaidEmployeePayslip(input: { organizationId: string; userId: string; runId: string; employeeId: string }) {
  await payrollManager(input.organizationId, input.userId);
  return withTenantTransaction(input.organizationId, async (tx) => {
    const [row] = await tx.select({ payslip: payrollPayslips, runEmployee: payrollRunEmployees, run: payrollRuns, period: payrollPeriods, snapshot: payrollCalculationSnapshots })
      .from(payrollPayslips)
      .innerJoin(payrollRunEmployees, eq(payrollPayslips.runEmployeeId, payrollRunEmployees.id))
      .innerJoin(payrollRuns, eq(payrollRunEmployees.runId, payrollRuns.id))
      .innerJoin(payrollPeriods, eq(payrollRuns.periodId, payrollPeriods.id))
      .innerJoin(payrollCalculationSnapshots, eq(payrollPayslips.snapshotId, payrollCalculationSnapshots.id))
      .where(and(eq(payrollPayslips.organizationId, input.organizationId), eq(payrollRuns.organizationId, input.organizationId), eq(payrollPayslips.employeeId, input.employeeId), eq(payrollRuns.id, input.runId), eq(payrollRunEmployees.paymentStatus, "paid"), inArray(payrollRuns.status, ["finalized", "locked"])));
    if (!row) throw new AppError("NOT_FOUND", "A paid payslip was not found for this employee and payroll period.", 404);
    const lineItems = await tx.select().from(payrollLineItems).where(and(eq(payrollLineItems.organizationId, input.organizationId), eq(payrollLineItems.snapshotId, row.snapshot.id)));
    return { ...row, lineItems };
  });
}

export async function listEmployeePayrollProfiles(input: { organizationId: string; userId: string }) {
  await payrollManager(input.organizationId, input.userId);
  await authorizeAny({ organizationId: input.organizationId, permissions: ["payroll.configure", "payroll.view"] });
  return withTenantTransaction(input.organizationId, async (tx) => {
    const rows = await tx
    .select({
      profile: employeePayrollProfiles,
      employee: {
        id: employees.id,
        displayName: employees.displayName,
        employeeId: employees.employeeId,
        status: employees.status,
      },
    })
    .from(employeePayrollProfiles)
    .innerJoin(employees, eq(employeePayrollProfiles.employeeId, employees.id))
    .where(eq(employeePayrollProfiles.organizationId, input.organizationId));
    const filtered = [];
    for (const row of rows) {
      const isOwner = await isOrganizationOwnerEmployee(input.organizationId, row.employee.id, tx);
      if (!isOwner || row.profile.status === "eligible") filtered.push(row);
    }
    return filtered;
  });
}

export async function upsertEmployeePayrollProfile(input: {
  organizationId: string;
  userId: string;
  employeeId: string;
  status?: "eligible" | "ineligible" | "on_hold";
  effectiveDate: string;
  panEncrypted?: string;
  bankMetadataEncrypted?: string;
  uan?: string;
  pfApplicable?: boolean;
  esiApplicable?: boolean;
  esiNumber?: string;
  professionalTaxApplicable?: boolean;
  tdsApplicable?: boolean;
  taxRegime?: "old" | "new";
}) {
  await payrollManager(input.organizationId, input.userId);
  await authorize({ organizationId: input.organizationId, permission: "payroll.configure" });
  const effectiveDate = input.effectiveDate?.trim() ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) || Number.isNaN(Date.parse(`${effectiveDate}T00:00:00Z`))) {
    throw new AppError("VALIDATION_ERROR", "Enter a valid effective date.", 400);
  }
  return withTenantTransaction(input.organizationId, async (tx) => {
  const [employee] = await tx.select().from(employees).where(and(eq(employees.id, input.employeeId), eq(employees.organizationId, input.organizationId)));
  if (!employee) throw new AppError("NOT_FOUND", "Employee was not found in this organization.", 404);
  if (await isOrganizationOwnerEmployee(input.organizationId, employee.id, tx) && (input.status ?? "eligible") !== "eligible") {
    throw new AppError("VALIDATION_ERROR", "The Organization Owner can only be added to payroll when explicitly marked eligible.", 400);
  }
  const [existing] = await tx.select().from(employeePayrollProfiles).where(and(eq(employeePayrollProfiles.organizationId, input.organizationId), eq(employeePayrollProfiles.employeeId, input.employeeId)));
  if (existing) {
    const [updated] = await tx
      .update(employeePayrollProfiles)
      .set({
        status: input.status ?? existing.status,
        effectiveDate,
        panEncrypted: input.panEncrypted !== undefined ? input.panEncrypted : existing.panEncrypted,
        bankMetadataEncrypted:
          input.bankMetadataEncrypted !== undefined
            ? input.bankMetadataEncrypted
            : existing.bankMetadataEncrypted,
        uan: input.uan !== undefined ? input.uan : existing.uan,
        pfApplicable: input.pfApplicable !== undefined ? input.pfApplicable : existing.pfApplicable,
        esiApplicable: input.esiApplicable !== undefined ? input.esiApplicable : existing.esiApplicable,
        esiNumber: input.esiNumber !== undefined ? input.esiNumber : existing.esiNumber,
        professionalTaxApplicable:
          input.professionalTaxApplicable !== undefined
            ? input.professionalTaxApplicable
            : existing.professionalTaxApplicable,
        tdsApplicable: input.tdsApplicable !== undefined ? input.tdsApplicable : existing.tdsApplicable,
        taxRegime: input.taxRegime ?? existing.taxRegime,
        updatedAt: new Date(),
      })
      .where(eq(employeePayrollProfiles.id, existing.id))
      .returning();
    await recordAuditInTransaction(tx, {
      actorUserId: input.userId,
      organizationId: input.organizationId,
      action: "payroll_profile_updated",
      resource: "employee_payroll_profile",
      resourceId: updated.id,
      metadata: { employeeId: input.employeeId, status: updated.status },
    });
    return updated;
  }

  const [created] = await tx
    .insert(employeePayrollProfiles)
    .values({
      organizationId: input.organizationId,
      employeeId: input.employeeId,
      status: input.status ?? "eligible",
      effectiveDate,
      panEncrypted: input.panEncrypted,
      bankMetadataEncrypted: input.bankMetadataEncrypted,
      uan: input.uan,
      pfApplicable: input.pfApplicable ?? false,
      esiApplicable: input.esiApplicable ?? false,
      esiNumber: input.esiNumber,
      professionalTaxApplicable: input.professionalTaxApplicable ?? false,
      tdsApplicable: input.tdsApplicable ?? true,
      taxRegime: input.taxRegime ?? "new",
    })
    .returning();
  await recordAuditInTransaction(tx, {
    actorUserId: input.userId,
    organizationId: input.organizationId,
    action: "payroll_profile_created",
    resource: "employee_payroll_profile",
    resourceId: created.id,
    metadata: { employeeId: input.employeeId, status: created.status },
  });
  return created;
  });
}
