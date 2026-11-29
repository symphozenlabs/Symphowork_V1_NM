import { expect, test, type Page } from "@playwright/test";

function createStatefulPayrollBackend() {
  const structures: Array<{
    id: string;
    name: string;
    currency: string;
    effectiveFrom: string;
    effectiveTo: string | null;
    description: string | null;
    status: "draft" | "active";
  }> = [];
  const components: Array<{
    id: string;
    code: string;
    name: string;
    type: "earning" | "deduction" | "employer_contribution";
    calculationMethod: "fixed" | "percentage" | "formula";
  }> = [];
  const links: Array<{ id: string; structureId: string; componentId: string; fixedAmount?: number; percentage?: number; displayOrder: number }> = [];
  const employees = [
    {
      id: "emp-1",
      displayName: "Aarav Sharma",
      employeeId: "EMP0011",
      designation: "Senior Engineer",
      department: "Engineering",
      joiningDate: "2026-03-01",
      phone: "+91-9800000011",
      officialEmail: "aarav@acme.test",
      profileStatus: null as string | null,
    },
    {
      id: "emp-2",
      displayName: "Meera Nair",
      employeeId: "EMP0012",
      designation: "QA Lead",
      department: "Engineering",
      joiningDate: "2026-03-01",
      phone: "+91-9800000012",
      officialEmail: "meera@acme.test",
      profileStatus: null as string | null,
    },
  ];
  const profiles: Array<{
    profile: {
      id: string;
      employeeId: string;
      status: string;
      effectiveDate: string;
      taxRegime: string;
      pfApplicable: boolean;
      esiApplicable: boolean;
      professionalTaxApplicable: boolean;
      tdsApplicable: boolean;
    };
    employee: { id: string; displayName: string; employeeId: string; status: string };
  }> = [];
  const assignments: Array<{
    assignment: { id: string; effectiveFrom: string; effectiveTo: string | null };
    employeeId: string;
    employeeName: string;
    structureName: string;
  }> = [];
  const periods: Array<{
    id: string;
    month: number;
    year: number;
    status: string;
    periodStart: string;
    periodEnd: string;
    prorationBasis: "calendar_days" | "working_days";
  }> = [];
  const runs: Array<{
    id: string;
    runNumber: string;
    periodId: string;
    status: string;
    employeeCount: number;
    pendingPaymentCount: number;
    grossTotal: number;
    deductionTotal: number;
    netTotal: number;
    employerContributionTotal: number;
    warningCount: number;
    errorCount: number;
  }> = [];
  const runRowsByRun = new Map<string, Array<{
    employee: { id: string; displayName: string; employeeId: string; userId: string | null; joiningDate: string | null };
    designationName: string | null;
    departmentName: string | null;
    employeeRole: string | null;
    salaryStructureName: string | null;
    runEmployee: { paymentStatus: "unpaid" | "paid"; paymentDate: string | null; paymentReference: string | null };
    snapshot: {
      grossEarnings: number;
      totalDeductions: number;
      netSalary: number;
      employerContributions: number;
      lopDays: number;
      payableDays: number;
      inputSnapshot: string;
      workingDays: number;
      presentDays: number;
      arrears: number;
    };
    lineItems: Array<{ code: string; name: string; type: string; amount: number; taxable: boolean }>;
  }>>();
  const tasks: Array<{
    id: string;
    status: string;
    entityType: string;
    entityId: string;
    stepName: string;
  }> = [];

  async function installOn(page: Page) {
    await page.route("**/api/**", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const p = url.pathname;
      const method = req.method();

      if (p === "/api/app/payroll/periods" && method === "GET") {
        return route.fulfill({ json: { success: true, periods } });
      }
      if (p === "/api/app/payroll/periods" && method === "POST") {
        const body = req.postDataJSON() as { month: number; year: number; prorationBasis: "calendar_days" | "working_days" };
        if (periods.some((x) => x.month === body.month && x.year === body.year)) {
          return route.fulfill({ status: 409, json: { success: false, error: { message: "A payroll period already exists for this month." } } });
        }
        const period = {
          id: `period-${periods.length + 1}`,
          month: body.month,
          year: body.year,
          status: "open",
          periodStart: `${body.year}-${String(body.month).padStart(2, "0")}-01`,
          periodEnd: `${body.year}-${String(body.month).padStart(2, "0")}-31`,
          prorationBasis: body.prorationBasis,
        };
        periods.unshift(period);
        return route.fulfill({ status: 201, json: { success: true, period } });
      }
      if (p === "/api/app/payroll/config" && method === "GET") {
        return route.fulfill({ json: { success: true, structures, components, statutory: [], tax: [], profiles: profiles.map((x) => x.profile) } });
      }
      if (p === "/api/app/payroll/config" && method === "POST") {
        const body = req.postDataJSON() as Record<string, any>;
        if (body.action === "structure") {
          const s = {
            id: `struct-${structures.length + 1}`,
            name: body.name,
            currency: body.currency,
            effectiveFrom: body.effectiveFrom,
            effectiveTo: body.effectiveTo || null,
            description: body.description || null,
            status: "draft" as const,
          };
          structures.push(s);
          return route.fulfill({ status: 201, json: { success: true, structure: s } });
        }
        if (body.action === "component") {
          const c = {
            id: `comp-${components.length + 1}`,
            code: body.code,
            name: body.name,
            type: body.type,
            calculationMethod: body.calculationMethod,
          };
          components.push(c);
          return route.fulfill({ status: 201, json: { success: true, component: c } });
        }
        if (body.action === "link_component") {
          const link = {
            id: `link-${links.length + 1}`,
            structureId: body.structureId,
            componentId: body.componentId,
            fixedAmount: body.fixedAmount,
            percentage: body.percentage,
            displayOrder: body.displayOrder ?? 1,
          };
          links.push(link);
          return route.fulfill({ status: 201, json: { success: true, link } });
        }
        if (body.action === "activate_structure") {
          const s = structures.find((x) => x.id === body.structureId);
          if (!s) return route.fulfill({ status: 404, json: { success: false, error: { message: "Not found" } } });
          if (!links.some((l) => l.structureId === s.id)) {
            return route.fulfill({ status: 400, json: { success: false, error: { message: "Cannot activate a salary structure with no linked components." } } });
          }
          s.status = "active";
          return route.fulfill({ json: { success: true, structure: s } });
        }
      }
      if (p === "/api/app/payroll/employee-options" && method === "GET") {
        return route.fulfill({ json: { success: true, employees } });
      }
      if (p === "/api/app/payroll/profiles" && method === "GET") {
        return route.fulfill({ json: { success: true, profiles } });
      }
      if (p === "/api/app/payroll/profiles" && method === "POST") {
        const body = req.postDataJSON() as Record<string, any>;
        const emp = employees.find((e) => e.id === body.employeeId)!;
        emp.profileStatus = body.status;
        const row = {
          profile: {
            id: `prof-${profiles.length + 1}`,
            employeeId: body.employeeId,
            status: body.status,
            effectiveDate: body.effectiveDate,
            taxRegime: body.taxRegime ?? "new",
            pfApplicable: Boolean(body.pfApplicable),
            esiApplicable: Boolean(body.esiApplicable),
            professionalTaxApplicable: Boolean(body.professionalTaxApplicable),
            tdsApplicable: Boolean(body.tdsApplicable),
          },
          employee: { id: emp.id, displayName: emp.displayName, employeeId: emp.employeeId, status: "active" },
        };
        profiles.push(row);
        return route.fulfill({ status: 201, json: { success: true, profile: row.profile } });
      }
      if (p === "/api/app/payroll/salary-assignments" && method === "GET") {
        return route.fulfill({ json: { success: true, assignments } });
      }
      if (p === "/api/app/payroll/salary-assignments" && method === "POST") {
        const body = req.postDataJSON() as Record<string, any>;
        const emp = employees.find((e) => e.id === body.employeeId)!;
        const struct = structures.find((s) => s.id === body.structureId)!;
        const row = {
          assignment: { id: `asg-${assignments.length + 1}`, effectiveFrom: body.effectiveFrom, effectiveTo: body.effectiveTo || null },
          employeeId: emp.id,
          employeeName: emp.displayName,
          structureName: struct.name,
        };
        assignments.push(row);
        return route.fulfill({ status: 201, json: { success: true, assignment: row.assignment } });
      }
      if (p === "/api/app/payroll/runs" && method === "GET") {
        return route.fulfill({ json: { success: true, runs } });
      }
      if (p === "/api/app/payroll/runs" && method === "POST") {
        const body = req.postDataJSON() as { periodId: string };
        const period = periods.find((x) => x.id === body.periodId)!;
        period.status = "under_review";
        const runId = `run-${runs.length + 1}`;
        const rows = [
          {
            employee: { id: "emp-1", displayName: "Aarav Sharma", employeeId: "EMP0011", userId: "u-1", joiningDate: "2026-03-01" },
            designationName: "Senior Engineer",
            departmentName: "Engineering",
            employeeRole: "EMPLOYEE",
            salaryStructureName: structures[0]?.name ?? "Standard Monthly",
            runEmployee: { paymentStatus: "unpaid" as const, paymentDate: null, paymentReference: null },
            snapshot: {
              grossEarnings: 59500,
              totalDeductions: 1000,
              netSalary: 58500,
              employerContributions: 0,
              lopDays: 2,
              payableDays: 19,
              inputSnapshot: "{}",
              workingDays: 21,
              presentDays: 19,
              arrears: 2500,
            },
            lineItems: [
              { code: "BASIC", name: "Basic Salary", type: "earning", amount: 42000, taxable: true },
              { code: "HRA", name: "House Rent Allowance", type: "earning", amount: 21000, taxable: true },
              { code: "LOP", name: "Loss of Pay", type: "deduction", amount: 6000, taxable: false },
              { code: "ADJ_ARREARS", name: "September increment arrears", type: "earning", amount: 2500, taxable: true },
              { code: "MED_DED", name: "Medical Insurance", type: "deduction", amount: 1000, taxable: false },
            ],
          },
          {
            employee: { id: "emp-2", displayName: "Meera Nair", employeeId: "EMP0012", userId: "u-2", joiningDate: "2026-03-01" },
            designationName: "QA Lead",
            departmentName: "Engineering",
            employeeRole: "EMPLOYEE",
            salaryStructureName: structures[0]?.name ?? "Standard Monthly",
            runEmployee: { paymentStatus: "unpaid" as const, paymentDate: null, paymentReference: null },
            snapshot: {
              grossEarnings: 63000,
              totalDeductions: 1000,
              netSalary: 62000,
              employerContributions: 0,
              lopDays: 0,
              payableDays: 21,
              inputSnapshot: "{}",
              workingDays: 21,
              presentDays: 21,
              arrears: 0,
            },
            lineItems: [
              { code: "BASIC", name: "Basic Salary", type: "earning", amount: 42000, taxable: true },
              { code: "HRA", name: "House Rent Allowance", type: "earning", amount: 21000, taxable: true },
              { code: "MED_DED", name: "Medical Insurance", type: "deduction", amount: 1000, taxable: false },
            ],
          },
        ];
        const run = {
          id: runId,
          runNumber: `RUN-${period.year}-${String(period.month).padStart(2, "0")}-1`,
          periodId: period.id,
          status: "under_review",
          employeeCount: 2,
          pendingPaymentCount: 0,
          grossTotal: 122500,
          deductionTotal: 2000,
          netTotal: 120500,
          employerContributionTotal: 0,
          warningCount: 0,
          errorCount: 0,
        };
        runs.unshift(run);
        runRowsByRun.set(runId, rows);
        tasks.unshift({ id: `task-${tasks.length + 1}`, status: "pending", entityType: "payroll_run", entityId: runId, stepName: "Finance or Owner approval" });
        return route.fulfill({ status: 201, json: { success: true, run } });
      }
      if (p.startsWith("/api/app/payroll/runs/") && p.endsWith("/finalize") && method === "POST") {
        const runId = p.split("/")[5];
        const run = runs.find((r) => r.id === runId)!;
        run.status = "finalized";
        run.pendingPaymentCount = (runRowsByRun.get(runId) ?? []).length;
        const period = periods.find((x) => x.id === run.periodId)!;
        period.status = "finalized";
        return route.fulfill({ json: { success: true, run } });
      }
      const payMatch = p.match(/^\/api\/app\/payroll\/runs\/([^/]+)\/employees\/([^/]+)\/pay$/);
      if (payMatch && method === "POST") {
        const [, runId, employeeId] = payMatch;
        const body = req.postDataJSON() as { paymentDate: string; paymentReference?: string };
        const run = runs.find((r) => r.id === runId)!;
        const row = (runRowsByRun.get(runId) ?? []).find((r) => r.employee.id === employeeId)!;
        row.runEmployee.paymentStatus = "paid";
        row.runEmployee.paymentDate = body.paymentDate;
        row.runEmployee.paymentReference = body.paymentReference || null;
        run.pendingPaymentCount = (runRowsByRun.get(runId) ?? []).filter((r) => r.runEmployee.paymentStatus === "unpaid").length;
        return route.fulfill({ json: { success: true, payment: row.runEmployee } });
      }
      const payslipMatch = p.match(/^\/api\/app\/payroll\/runs\/([^/]+)\/employees\/([^/]+)\/payslip$/);
      if (payslipMatch && method === "GET") {
        const [, runId, employeeId] = payslipMatch;
        const run = runs.find((r) => r.id === runId)!;
        const period = periods.find((x) => x.id === run.periodId)!;
        const row = (runRowsByRun.get(runId) ?? []).find((r) => r.employee.id === employeeId)!;
        const emp = employees.find((e) => e.id === employeeId)!;
        if (row.runEmployee.paymentStatus !== "paid") {
          return route.fulfill({ status: 404, json: { success: false, error: { message: "A paid payslip was not found for this employee and payroll period." } } });
        }
        return route.fulfill({
          json: {
            success: true,
            payslip: {
              payslip: {
                payslipNumber: `PSL-${period.year}-${String(period.month).padStart(2, "0")}-${emp.employeeId}`,
                generatedAt: "2026-10-31T10:00:00Z",
                employeeName: emp.displayName,
                phone: emp.phone,
                officialEmail: emp.officialEmail,
                joiningDate: emp.joiningDate,
              },
              runEmployee: row.runEmployee,
              run,
              period,
              snapshot: row.snapshot,
              lineItems: row.lineItems,
            },
          },
        });
      }
      if (/^\/api\/app\/payroll\/runs\/[^/]+$/.test(p) && method === "GET") {
        const runId = p.split("/").pop()!;
        const run = runs.find((r) => r.id === runId)!;
        const period = periods.find((x) => x.id === run.periodId)!;
        return route.fulfill({ json: { success: true, run, period, rows: runRowsByRun.get(runId) ?? [] } });
      }
      if (p === "/api/app/payroll/payslips" && method === "GET") {
        const paidItems: unknown[] = [];
        for (const run of runs) {
          if (!["finalized", "locked"].includes(run.status)) continue;
          const period = periods.find((x) => x.id === run.periodId)!;
          const row = (runRowsByRun.get(run.id) ?? []).find((r) => r.employee.id === "emp-1" && r.runEmployee.paymentStatus === "paid");
          if (row) {
            const emp = employees.find((e) => e.id === "emp-1")!;
            paidItems.push({
              payslip: {
                payslipNumber: `PSL-${period.year}-${String(period.month).padStart(2, "0")}-${emp.employeeId}`,
                generatedAt: "2026-10-31T10:00:00Z",
                employeeName: emp.displayName,
                phone: emp.phone,
                officialEmail: emp.officialEmail,
                joiningDate: emp.joiningDate,
              },
              runEmployee: row.runEmployee,
              run,
              period,
              snapshot: row.snapshot,
              employee: { displayName: emp.displayName, employeeId: emp.employeeId },
              lineItems: row.lineItems,
            });
          }
        }
        return route.fulfill({ json: { success: true, payslips: paidItems } });
      }
      if (p === "/api/app/approvals" && method === "GET") {
        return route.fulfill({ json: { success: true, tasks } });
      }
      if (/^\/api\/app\/approvals\/[^/]+$/.test(p) && method === "POST") {
        const taskId = p.split("/").pop()!;
        const task = tasks.find((t) => t.id === taskId)!;
        task.status = "approved";
        const run = runs.find((r) => r.id === task.entityId)!;
        run.status = "approved";
        const period = periods.find((x) => x.id === run.periodId)!;
        period.status = "approved";
        return route.fulfill({ json: { success: true, result: { status: "approved", entityType: "payroll_run", entityId: run.id } } });
      }
      return route.fulfill({ json: { success: true } });
    });
  }

  return { installOn };
}

test("complete UI payroll workflow: configure -> calculate -> approve -> finalize -> individual pay -> payslip & print -> staff payslip self-service", async ({ page }) => {
  const backend = createStatefulPayrollBackend();
  await backend.installOn(page);
  await page.addInitScript(() => {
    (window as unknown as { __printCalls: number }).__printCalls = 0;
    window.print = () => {
      (window as unknown as { __printCalls: number }).__printCalls += 1;
    };
  });

  await page.goto("/?view=payroll&canMarkPaid=true&canViewMyPayslips=true");

  // 1-3. Create structure, add components, link, activate
  await page.getByRole("button", { name: "Salary structures & components" }).click();
  await page.getByRole("button", { name: "Create salary structure" }).click();
  await page.getByPlaceholder("e.g. Monthly Standard Salary").fill("Monthly Standard Salary");
  await page.getByLabel("Effective from", { exact: true }).fill("2026-01-01");
  await page.getByRole("button", { name: "Create draft" }).click();

  await page.getByRole("button", { name: "Add salary component" }).click();
  await page.getByLabel("Component code").fill("BASIC");
  await page.getByLabel("Component name").fill("Basic Salary");
  await page.getByRole("button", { name: "Add component" }).click();

  await page.getByRole("button", { name: "Link component" }).first().click();
  await page.locator("#payroll-field-1").selectOption({ index: 1 });
  await page.getByLabel("Fixed amount (₹)", { exact: true }).fill("42000");
  await page.getByRole("button", { name: "Save component link" }).click();

  await page.getByRole("button", { name: "Activate structure" }).click();
  await expect(page.getByText("active", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  // 4. Create eligible payroll profile for Aarav Sharma
  await page.getByRole("button", { name: "Employee payroll profiles" }).click();
  await page.getByLabel("Profile employee", { exact: true }).selectOption("emp-1");
  await page.getByRole("button", { name: "Save employee payroll profile" }).click();

  // 5. Assign salary structure
  await page.getByRole("button", { name: "Assign salary structure" }).click();
  await page.getByLabel("Salary employee", { exact: true }).selectOption("emp-1");
  await page.getByLabel("Salary structure", { exact: true }).selectOption({ index: 1 });
  await page.getByLabel("Salary effective from", { exact: true }).fill("2026-03-01");
  await page.getByRole("dialog", { name: "Assign salary structure" }).getByRole("button", { name: "Assign structure", exact: true }).click();

  // 6. Create payroll period (Step 1)
  await page.getByRole("button", { name: "1. Choose month" }).click();
  await page.getByRole("button", { name: "Create payroll period" }).click();
  await page.locator('select[name="month"]').selectOption("10");
  await page.locator('input[name="year"]').fill("2026");
  await page.locator('select[name="prorationBasis"]').selectOption("working_days");
  await page.getByRole("button", { name: "Create period", exact: true }).click();

  // 8. Calculate payroll (Step 4)
  await page.getByRole("button", { name: "4. Calculate" }).click();
  await page.getByRole("button", { name: "Calculate Payroll" }).click();

  // 9-10. Review calculations & salary breakup (Step 5)
  await page.getByRole("button", { name: "5. Review & approve" }).click();
  await page.getByRole("button", { name: "Review calculations" }).click();
  await expect(page.locator("span").filter({ hasText: "Aarav Sharma (EMP0011)" })).toBeVisible();
  await expect(page.getByText(/Working days: 21 · Present days: 19/)).toBeVisible();
  await expect(page.getByText(/Arrears: ₹2,500/)).toBeVisible();
  await page.getByRole("button", { name: "Salary breakup" }).first().click();
  await expect(page.getByRole("dialog", { name: "Employee salary breakup" })).toContainText("Basic Salary");
  await expect(page.getByRole("dialog", { name: "Employee salary breakup" })).toContainText("₹58,500");
  await page.getByRole("dialog", { name: "Employee salary breakup" }).getByRole("button", { name: "Close", exact: true }).click();

  // 11. Approve in Approval Inbox
  await page.goto("/?view=approvals");
  await expect(page.getByText("payroll run")).toBeVisible();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Approval approved successfully.")).toBeVisible();

  // 12. Return to Payroll and Finalize Run
  await page.goto("/?view=payroll&canMarkPaid=true&canViewMyPayslips=true");
  await page.getByRole("button", { name: "5. Review & approve" }).click();
  await page.getByRole("button", { name: "Finalize run", exact: true }).click();
  await page.getByRole("button", { name: "Finalize Run", exact: true }).click();
  await expect(page.getByText("Finalized · Employee payment states are tracked separately")).toBeVisible();

  // 13-15. Mark Paid individually for Aarav ONLY, verify Meera stays unpaid and payslip Eye icon appears only for Aarav
  await page.getByRole("button", { name: "6. Record payments" }).click();
  await page.getByRole("button", { name: "Review calculations" }).click();
  await expect(page.getByRole("button", { name: "View paid payslip for Aarav Sharma" })).toHaveCount(0);
  await page.getByRole("button", { name: "Mark Paid" }).first().click();
  await page.getByLabel("Payment Reference / UTR Number (optional)").fill("UTR-UI-1001");
  await page.getByLabel("Payment Date").fill("2026-10-31");
  await page.getByRole("button", { name: "Confirm & Record Payment" }).click();

  await expect(page.getByText("Paid · 2026-10-31")).toBeVisible();
  await expect(page.getByText("Reference: UTR-UI-1001")).toBeVisible();
  await expect(page.getByText("Unpaid · finalized")).toBeVisible();
  await expect(page.getByRole("button", { name: "View paid payslip for Aarav Sharma" })).toBeVisible();
  await expect(page.getByRole("button", { name: "View paid payslip for Meera Nair" })).toHaveCount(0);

  // 16-18. Open admin paid payslip modal, validate fields, and test Print / Save PDF
  await page.getByRole("button", { name: "View paid payslip for Aarav Sharma" }).click();
  const adminDialog = page.getByRole("dialog", { name: "Paid payslip" });
  await expect(adminDialog).toContainText("Aarav Sharma");
  await expect(adminDialog).toContainText("Payslip · 10/2026");
  await expect(adminDialog).toContainText("+91-9800000011");
  await expect(adminDialog).toContainText("aarav@acme.test");
  await expect(adminDialog).toContainText("2026-03-01");
  await expect(adminDialog).toContainText("Working Days: 21");
  await expect(adminDialog).toContainText("Days Present: 19");
  await expect(adminDialog).toContainText("Basic Salary");
  await expect(adminDialog).toContainText("₹2,500");
  await expect(adminDialog).toContainText("₹58,500");
  await adminDialog.getByRole("button", { name: "Print / Save PDF" }).click();
  expect(await page.evaluate(() => (window as unknown as { __printCalls: number }).__printCalls)).toBe(1);

  // 16-18 (Staff self-service /app/payroll/payslips UI)
  await page.goto("/?view=payslips");
  await page.addInitScript(() => {
    (window as unknown as { __printCalls: number }).__printCalls = 0;
    window.print = () => {
      (window as unknown as { __printCalls: number }).__printCalls += 1;
    };
  });
  await page.reload();
  await expect(page.getByText("PSL-2026-10-EMP0011")).toBeVisible();
  await page.getByRole("button", { name: "View Payslip" }).click();
  const staffDialog = page.getByRole("dialog");
  await expect(staffDialog.locator("h3.text-center")).toContainText("Payslip Month · 10/2026");
  await expect(staffDialog).toContainText("Aarav Sharma");
  await expect(staffDialog).toContainText("+91-9800000011");
  await expect(staffDialog).toContainText("aarav@acme.test");
  await expect(staffDialog).toContainText("2026-03-01");
  await expect(staffDialog).toContainText("21");
  await expect(staffDialog).toContainText("19");
  await expect(staffDialog).toContainText("Basic Salary");
  await expect(staffDialog).toContainText("₹2,500.00");
  await expect(staffDialog).toContainText("₹58,500.00");
  await staffDialog.getByRole("button", { name: "Print / Save PDF" }).click();
  expect(await page.evaluate(() => (window as unknown as { __printCalls: number }).__printCalls)).toBe(1);
});

test("enforces role UI visibility across AppShell navigation and PayrollDashboard Mark Paid button", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    await route.fulfill({ json: { success: true, unreadCount: 0, count: 0, eligible: false, periods: [], runs: [{ id: "r1", runNumber: "RUN-1", status: "finalized", employeeCount: 1, pendingPaymentCount: 1, grossTotal: 1000, deductionTotal: 0, netTotal: 1000, employerContributionTotal: 0, warningCount: 0, errorCount: 0 }], employees: [], assignments: [], structures: [], components: [], profiles: [] } });
  });

  // ORGANIZATION_OWNER sees Payroll & Approvals, NEVER sees Payslips
  await page.goto("/?view=shell&role=ORGANIZATION_OWNER");
  const nav = page.getByRole("navigation", { name: "Workspace navigation" });
  await expect(nav.getByRole("link", { name: "Payroll" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Approvals" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Payslips" })).toHaveCount(0);

  // ORG_ADMIN sees Payroll, Approvals, and Payslips
  await page.goto("/?view=shell&role=ORG_ADMIN");
  await expect(nav.getByRole("link", { name: "Payroll" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Approvals" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Payslips" })).toBeVisible();

  // HR_ADMIN & FINANCE_MANAGER see Payroll, Approvals, and Payslips
  for (const role of ["HR_ADMIN", "FINANCE_MANAGER", "FINANCE_ADMIN"]) {
    await page.goto(`/?view=shell&role=${role}`);
    await expect(nav.getByRole("link", { name: "Payroll" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Approvals" })).toBeVisible();
    await expect(nav.getByRole("link", { name: "Payslips" })).toBeVisible();
  }

  // EMPLOYEE sees Payslips, NEVER sees Payroll
  await page.goto("/?view=shell&role=EMPLOYEE");
  await expect(nav.getByRole("link", { name: "Payroll" })).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "Payslips" })).toBeVisible();

  // PayrollDashboard with canMarkPaid=false (HR_ADMIN / FINANCE_ADMIN) hides Mark Paid button on Step 6
  await page.route("**/api/app/payroll/runs/r1", async (route) => {
    await route.fulfill({
      json: {
        success: true,
        run: { id: "r1", runNumber: "RUN-1", status: "finalized", employeeCount: 1, pendingPaymentCount: 1, grossTotal: 1000, deductionTotal: 0, netTotal: 1000, employerContributionTotal: 0, warningCount: 0, errorCount: 0 },
        rows: [{ employee: { id: "e1", displayName: "Staff One", employeeId: "EMP1", userId: "u1", joiningDate: "2026-01-01" }, designationName: null, departmentName: null, employeeRole: "EMPLOYEE", salaryStructureName: "Std", runEmployee: { paymentStatus: "unpaid", paymentDate: null, paymentReference: null }, snapshot: { grossEarnings: 1000, totalDeductions: 0, netSalary: 1000, employerContributions: 0, lopDays: 0, payableDays: 20, inputSnapshot: "{}", workingDays: 20, presentDays: 20, arrears: 0 }, lineItems: [] }],
      },
    });
  });
  await page.goto("/?view=payroll&canMarkPaid=false");
  await page.getByRole("button", { name: "6. Record payments" }).click();
  await page.getByRole("button", { name: "Review calculations" }).click();
  await expect(page.getByText("Staff One (EMP1)")).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark Paid" })).toHaveCount(0);
});

test("displays clean errors and clears loading states on payroll and payslip API failures", async ({ page }) => {
  await page.route("**/api/app/payroll/payslips", async (route) => {
    await route.fulfill({ status: 403, json: { success: false, error: { message: "Organization owners do not have access to staff payslip self-service." } } });
  });
  await page.goto("/?view=payslips");
  await expect(page.getByText("Loading payslips…")).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("Organization owners do not have access");

  await page.route("**/api/**", async (route) => {
    if (route.request().url().includes("/api/app/payroll/periods")) {
      return route.fulfill({ status: 500, json: { success: false, error: { message: "Something went wrong." } } });
    }
    return route.fulfill({ json: { success: true, runs: [], employees: [], assignments: [], structures: [], components: [], profiles: [] } });
  });
  await page.goto("/?view=payroll");
  await expect(page.getByText("Loading payroll periods…")).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("Something went wrong.");
});
