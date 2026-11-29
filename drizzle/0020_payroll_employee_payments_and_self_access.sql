ALTER TABLE "payroll_run_employees"
  ADD COLUMN "payment_status" varchar(20) DEFAULT 'unpaid' NOT NULL,
  ADD COLUMN "payment_date" date,
  ADD COLUMN "payment_reference" varchar(180),
  ADD COLUMN "marked_paid_by_user_id" uuid REFERENCES "users"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "payroll_run_employees"
  ADD CONSTRAINT "payroll_run_employees_payment_status_check"
  CHECK ("payment_status" IN ('unpaid', 'paid'));
--> statement-breakpoint
ALTER TABLE "payroll_run_employees"
  ADD CONSTRAINT "payroll_run_employees_paid_fields_check"
  CHECK (("payment_status" = 'unpaid' AND "payment_date" IS NULL AND "marked_paid_by_user_id" IS NULL)
      OR ("payment_status" = 'paid' AND "payment_date" IS NOT NULL AND "marked_paid_by_user_id" IS NOT NULL));
--> statement-breakpoint
ALTER TABLE "payroll_periods" ADD COLUMN "proration_basis" "payroll_proration_basis";
--> statement-breakpoint
ALTER TABLE "payroll_calculation_snapshots"
  ADD COLUMN "working_days" real DEFAULT 0 NOT NULL,
  ADD COLUMN "present_days" real DEFAULT 0 NOT NULL,
  ADD COLUMN "arrears" real DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payroll_payslips"
  ADD COLUMN "employee_name" varchar(180),
  ADD COLUMN "phone" varchar(40),
  ADD COLUMN "official_email" varchar(320),
  ADD COLUMN "joining_date" date;
--> statement-breakpoint
DROP POLICY "employee_payroll_profiles_tenant_isolation" ON "employee_payroll_profiles";
CREATE POLICY "employee_payroll_profiles_tenant_isolation" ON "employee_payroll_profiles"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM employees e WHERE e.id = employee_payroll_profiles.employee_id AND e.organization_id = employee_payroll_profiles.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM employees e WHERE e.id = employee_payroll_profiles.employee_id AND e.organization_id = employee_payroll_profiles.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))));
--> statement-breakpoint
DROP POLICY "employee_salary_assignments_tenant_isolation" ON "employee_salary_assignments";
CREATE POLICY "employee_salary_assignments_tenant_isolation" ON "employee_salary_assignments"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM employees e WHERE e.id = employee_salary_assignments.employee_id AND e.organization_id = employee_salary_assignments.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM employees e WHERE e.id = employee_salary_assignments.employee_id AND e.organization_id = employee_salary_assignments.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))));
--> statement-breakpoint
DROP POLICY "salary_structures_tenant_isolation" ON "salary_structures";
CREATE POLICY "salary_structures_tenant_isolation" ON "salary_structures"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM employee_salary_assignments a JOIN employees e ON e.id = a.employee_id WHERE a.structure_id = salary_structures.id AND a.organization_id = salary_structures.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "salary_components_tenant_isolation" ON "salary_components";
CREATE POLICY "salary_components_tenant_isolation" ON "salary_components"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM salary_structure_components sc JOIN employee_salary_assignments a ON a.structure_id = sc.structure_id JOIN employees e ON e.id = a.employee_id WHERE sc.component_id = salary_components.id AND sc.organization_id = salary_components.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "salary_structure_components_tenant_isolation" ON "salary_structure_components";
CREATE POLICY "salary_structure_components_tenant_isolation" ON "salary_structure_components"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM employee_salary_assignments a JOIN employees e ON e.id = a.employee_id WHERE a.structure_id = salary_structure_components.structure_id AND a.organization_id = salary_structure_components.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "payroll_run_employees_tenant_isolation" ON "payroll_run_employees";
CREATE POLICY "payroll_run_employees_tenant_isolation" ON "payroll_run_employees"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR (payment_status = 'paid' AND EXISTS (SELECT 1 FROM employees e WHERE e.id = payroll_run_employees.employee_id AND e.organization_id = payroll_run_employees.organization_id AND e.user_id::text = current_setting('app.current_user_id', true)))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "payroll_payslips_tenant_isolation" ON "payroll_payslips";
CREATE POLICY "payroll_payslips_tenant_isolation" ON "payroll_payslips"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR (EXISTS (SELECT 1 FROM employees e WHERE e.id = payroll_payslips.employee_id AND e.organization_id = payroll_payslips.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))
        AND EXISTS (SELECT 1 FROM payroll_run_employees re WHERE re.id = payroll_payslips.run_employee_id AND re.organization_id = payroll_payslips.organization_id AND re.payment_status = 'paid'))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "payroll_calculation_snapshots_tenant_isolation" ON "payroll_calculation_snapshots";
CREATE POLICY "payroll_calculation_snapshots_tenant_isolation" ON "payroll_calculation_snapshots"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR (EXISTS (SELECT 1 FROM employees e WHERE e.id = payroll_calculation_snapshots.employee_id AND e.organization_id = payroll_calculation_snapshots.organization_id AND e.user_id::text = current_setting('app.current_user_id', true))
        AND EXISTS (SELECT 1 FROM payroll_run_employees re WHERE re.id = payroll_calculation_snapshots.run_employee_id AND re.organization_id = payroll_calculation_snapshots.organization_id AND re.payment_status = 'paid'))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "payroll_line_items_tenant_isolation" ON "payroll_line_items";
CREATE POLICY "payroll_line_items_tenant_isolation" ON "payroll_line_items"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM payroll_calculation_snapshots s JOIN employees e ON e.id = s.employee_id JOIN payroll_run_employees re ON re.id = s.run_employee_id WHERE s.id = payroll_line_items.snapshot_id AND s.organization_id = payroll_line_items.organization_id AND e.user_id::text = current_setting('app.current_user_id', true) AND re.payment_status = 'paid')))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "payroll_runs_tenant_isolation" ON "payroll_runs";
CREATE POLICY "payroll_runs_tenant_isolation" ON "payroll_runs"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM payroll_run_employees re JOIN employees e ON e.id = re.employee_id WHERE re.run_id = payroll_runs.id AND re.organization_id = payroll_runs.organization_id AND re.payment_status = 'paid' AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "payroll_periods_tenant_isolation" ON "payroll_periods";
CREATE POLICY "payroll_periods_tenant_isolation" ON "payroll_periods"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM payroll_runs r JOIN payroll_run_employees re ON re.run_id = r.id JOIN employees e ON e.id = re.employee_id WHERE r.period_id = payroll_periods.id AND r.organization_id = payroll_periods.organization_id AND re.payment_status = 'paid' AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
--> statement-breakpoint
DROP POLICY "payroll_adjustments_tenant_isolation" ON "payroll_adjustments";
CREATE POLICY "payroll_adjustments_tenant_isolation" ON "payroll_adjustments"
  USING (organization_id::text = current_setting('app.current_organization_id', true)
    AND (coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = ''
      OR EXISTS (SELECT 1 FROM payroll_periods p JOIN payroll_runs r ON r.period_id = p.id JOIN payroll_run_employees re ON re.run_id = r.id JOIN employees e ON e.id = re.employee_id WHERE p.id = payroll_adjustments.period_id AND p.organization_id = payroll_adjustments.organization_id AND re.employee_id = payroll_adjustments.employee_id AND re.payment_status = 'paid' AND e.user_id::text = current_setting('app.current_user_id', true))))
  WITH CHECK (organization_id::text = current_setting('app.current_organization_id', true)
    AND coalesce(nullif(current_setting('app.current_user_id', true), ''), '') = '');
