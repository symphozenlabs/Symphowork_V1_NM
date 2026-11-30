CREATE TABLE IF NOT EXISTS "employee_suspensions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"user_id" uuid,
	"status" varchar(30) DEFAULT 'active' NOT NULL,
	"reason" varchar(1000) NOT NULL,
	"previous_employee_status" varchar(40) NOT NULL,
	"previous_membership_status" varchar(40) NOT NULL,
	"suspended_by_user_id" uuid,
	"suspended_at" timestamp with time zone DEFAULT now() NOT NULL,
	"scheduled_reactivation_date" date NOT NULL,
	"scheduled_reactivation_at" timestamp with time zone NOT NULL,
	"actual_reactivated_at" timestamp with time zone,
	"reactivated_by_user_id" uuid,
	"reactivation_type" varchar(30),
	"reactivation_reason" varchar(1000),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_suspensions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "employee_suspensions_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "employee_suspensions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "employee_suspensions_suspended_by_user_id_users_id_fk" FOREIGN KEY ("suspended_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "employee_suspensions_reactivated_by_user_id_users_id_fk" FOREIGN KEY ("reactivated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "employee_suspensions_status_check" CHECK ("status" IN ('active', 'reactivated', 'offboarded')),
	CONSTRAINT "employee_suspensions_reactivation_type_check" CHECK ("reactivation_type" IS NULL OR "reactivation_type" IN ('automatic', 'manual', 'offboarded'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "employee_suspensions_org_employee_idx" ON "employee_suspensions" USING btree ("organization_id", "employee_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "employee_suspensions_active_expiry_idx" ON "employee_suspensions" USING btree ("status", "scheduled_reactivation_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "employee_suspensions_one_active_per_emp_idx" ON "employee_suspensions" USING btree ("organization_id", "employee_id") WHERE ("status" = 'active');
--> statement-breakpoint
ALTER TABLE "employee_suspensions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "employee_suspensions_tenant_isolation" ON "employee_suspensions";
--> statement-breakpoint
CREATE POLICY "employee_suspensions_tenant_isolation" ON "employee_suspensions"
  USING (
    organization_id::text = current_setting('app.current_organization_id', true)
    OR current_setting('app.is_platform_owner', true) = 'true'
  )
  WITH CHECK (
    organization_id::text = current_setting('app.current_organization_id', true)
    OR current_setting('app.is_platform_owner', true) = 'true'
  );
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sympowork_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "employee_suspensions" TO sympowork_app;
  END IF;
END $$;
