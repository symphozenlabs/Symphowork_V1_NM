import { and, eq } from "drizzle-orm";
import { withTenantTransaction } from "@/db/client";
import {
  employeePayrollProfiles,
  employees,
  payrollStatutoryConfigurations,
  payrollTaxConfigurations,
  salaryComponents,
  salaryStructureComponents,
  salaryStructures,
} from "@/db/schema";
import { errorResponse, getDriverCode, AppError } from "@/lib/errors";
import { authorize } from "@/modules/tenancy/authorization";
import { resolveTenantContext } from "@/modules/tenancy/context";
import { requirePayrollManagementRole } from "@/modules/payroll/access";
import { isOrganizationOwnerEmployee } from "@/modules/employees/service";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const COMPONENT_TYPES = new Set(["earning", "deduction", "employer_contribution"]);
const CALCULATION_METHODS = new Set(["fixed", "percentage", "formula"]);

function isRealIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validateSalaryStructureInput(body: {
  name?: string;
  currency?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  description?: string;
  frequency?: string;
}) {
  const name = body.name?.trim() ?? "";
  const currency = body.currency?.trim().toUpperCase() ?? "";
  const effectiveFrom = body.effectiveFrom?.trim() ?? "";
  const effectiveTo = body.effectiveTo?.trim() || null;
  const description = body.description?.trim() || null;
  const frequency = body.frequency?.trim() || "monthly";

  if (!name) throw new AppError("VALIDATION_ERROR", "Enter a salary structure name.", 400);
  if (name.length > 160) throw new AppError("VALIDATION_ERROR", "Structure name must be 160 characters or fewer.", 400);
  if (description && description.length > 500) {
    throw new AppError("VALIDATION_ERROR", "Description must be 500 characters or fewer.", 400);
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new AppError("VALIDATION_ERROR", "Enter a valid three-letter currency code, such as INR.", 400);
  }
  if (!isRealIsoDate(effectiveFrom)) throw new AppError("VALIDATION_ERROR", "Enter a valid Effective from date.", 400);
  if (effectiveTo && !isRealIsoDate(effectiveTo)) {
    throw new AppError("VALIDATION_ERROR", "Enter a valid Effective to date or leave it blank.", 400);
  }
  if (effectiveTo && effectiveTo < effectiveFrom) {
    throw new AppError("VALIDATION_ERROR", "Effective to must be on or after Effective from.", 400);
  }
  if (frequency.length > 30) {
    throw new AppError("VALIDATION_ERROR", "Pay frequency must be 30 characters or fewer.", 400);
  }
  return { name, currency, effectiveFrom, effectiveTo, description, frequency };
}

function mapPayrollConfigDriverError(error: unknown): never {
  const code = getDriverCode(error);
  if (code === "23505") {
    throw new AppError("VALIDATION_ERROR", "A matching payroll configuration record already exists.", 409);
  }
  if (code === "22007") {
    throw new AppError("VALIDATION_ERROR", "Enter valid calendar dates in YYYY-MM-DD format.", 400);
  }
  if (code === "22001") {
    throw new AppError("VALIDATION_ERROR", "One or more entered values exceed the allowed field length.", 400);
  }
  throw error;
}

export async function GET() {
  try {
    const tenant = await resolveTenantContext();
    requirePayrollManagementRole(tenant);
    await authorize({ organizationId: tenant.organization.id, permission: "payroll.configure" });

    const configuration = await withTenantTransaction(tenant.organization.id, async (tx) => {
      const [structures, components, statutory, tax, profileRows] = await Promise.all([
        tx.select().from(salaryStructures).where(eq(salaryStructures.organizationId, tenant.organization!.id)),
        tx.select().from(salaryComponents).where(eq(salaryComponents.organizationId, tenant.organization!.id)),
        tx.select().from(payrollStatutoryConfigurations).where(eq(payrollStatutoryConfigurations.organizationId, tenant.organization!.id)),
        tx.select().from(payrollTaxConfigurations).where(eq(payrollTaxConfigurations.organizationId, tenant.organization!.id)),
        tx.select({ profile: employeePayrollProfiles, employeeId: employees.id }).from(employeePayrollProfiles)
          .innerJoin(employees, eq(employeePayrollProfiles.employeeId, employees.id))
          .where(eq(employeePayrollProfiles.organizationId, tenant.organization!.id)),
      ]);
      const profiles = [];
      for (const row of profileRows) {
        const isOwner = await isOrganizationOwnerEmployee(tenant.organization!.id, row.employeeId, tx);
        if (!isOwner || row.profile.status === "eligible") profiles.push(row.profile);
      }
      return { structures, components, statutory, tax, profiles };
    });

    return Response.json({ success: true, ...configuration });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const tenant = await resolveTenantContext();
    requirePayrollManagementRole(tenant);
    await authorize({ organizationId: tenant.organization.id, permission: "payroll.configure" });

    const body = (await request.json()) as {
      action?: string;
      id?: string;
      structureId?: string;
      componentId?: string;
      name?: string;
      description?: string;
      effectiveFrom?: string;
      effectiveTo?: string;
      currency?: string;
      frequency?: string;
      code?: string;
      type?: "earning" | "deduction" | "employer_contribution";
      calculationMethod?: "fixed" | "percentage" | "formula";
      taxable?: boolean;
      statutory?: boolean;
      proratable?: boolean;
      fixedAmount?: number;
      percentage?: number;
      formulaReference?: string;
      displayOrder?: number;
      stateCode?: string;
      configuration?: Record<string, unknown>;
      regime?: "old" | "new";
      financialYear?: string;
    };

    const organizationId = tenant.organization.id;
    return await withTenantTransaction(organizationId, async (tx) => {
      try {
        if (body.action === "structure") {
          const input = validateSalaryStructureInput(body);
          const [structure] = await tx
            .insert(salaryStructures)
            .values({
              organizationId,
              name: input.name,
              description: input.description,
              effectiveFrom: input.effectiveFrom,
              effectiveTo: input.effectiveTo,
              currency: input.currency,
              frequency: input.frequency,
              status: "draft",
            })
            .returning();
          return Response.json({ success: true, structure }, { status: 201 });
        }

        if (body.action === "update_structure") {
          if (!body.structureId) throw new AppError("VALIDATION_ERROR", "Select a salary structure to update.", 400);
          const input = validateSalaryStructureInput(body);
          const [existing] = await tx.select().from(salaryStructures).where(and(eq(salaryStructures.id, body.structureId), eq(salaryStructures.organizationId, organizationId)));
          if (!existing) throw new AppError("NOT_FOUND", "Salary structure was not found.", 404);
          if (existing.status !== "draft") throw new AppError("VALIDATION_ERROR", "Only draft salary structures can be edited.", 409);
          const [structure] = await tx.update(salaryStructures).set({
            name: input.name,
            description: input.description,
            effectiveFrom: input.effectiveFrom,
            effectiveTo: input.effectiveTo,
            currency: input.currency,
            frequency: body.frequency?.trim() || existing.frequency,
            updatedAt: new Date(),
          }).where(and(eq(salaryStructures.id, existing.id), eq(salaryStructures.organizationId, organizationId))).returning();
          return Response.json({ success: true, structure });
        }

        if (body.action === "activate_structure") {
          if (!body.structureId) throw new AppError("VALIDATION_ERROR", "Structure ID is required.", 400);
          const [structure] = await tx
            .select()
            .from(salaryStructures)
            .where(and(eq(salaryStructures.id, body.structureId), eq(salaryStructures.organizationId, organizationId)));
          if (!structure) throw new AppError("NOT_FOUND", "Salary structure was not found.", 404);
          const links = await tx
            .select()
            .from(salaryStructureComponents)
            .where(and(eq(salaryStructureComponents.structureId, structure.id), eq(salaryStructureComponents.organizationId, organizationId)));
          if (!links.length) {
            throw new AppError("VALIDATION_ERROR", "Cannot activate a salary structure with no linked components.", 400);
          }
          const [updated] = await tx
            .update(salaryStructures)
            .set({ status: "active", updatedAt: new Date() })
            .where(and(eq(salaryStructures.id, structure.id), eq(salaryStructures.organizationId, organizationId)))
            .returning();
          return Response.json({ success: true, structure: updated });
        }

        if (body.action === "component") {
          const code = body.code?.trim().toUpperCase() ?? "";
          const name = body.name?.trim() ?? "";
          if (!code || !name || !body.type || !body.calculationMethod) {
            throw new AppError("VALIDATION_ERROR", "Component code, name, type, and calculation method are required.", 400);
          }
          if (code.length > 60 || !/^[A-Z0-9_-]+$/.test(code)) {
            throw new AppError("VALIDATION_ERROR", "Component code must be 60 characters or fewer using letters, numbers, underscores, or hyphens.", 400);
          }
          if (name.length > 120) {
            throw new AppError("VALIDATION_ERROR", "Component name must be 120 characters or fewer.", 400);
          }
          if (!COMPONENT_TYPES.has(body.type)) {
            throw new AppError("VALIDATION_ERROR", "Select a valid salary component type.", 400);
          }
          if (!CALCULATION_METHODS.has(body.calculationMethod)) {
            throw new AppError("VALIDATION_ERROR", "Select a valid calculation method.", 400);
          }
          const [duplicate] = await tx
            .select({ id: salaryComponents.id })
            .from(salaryComponents)
            .where(and(eq(salaryComponents.organizationId, organizationId), eq(salaryComponents.code, code)));
          if (duplicate) {
            throw new AppError("VALIDATION_ERROR", `A salary component with code ${code} already exists.`, 409);
          }
          const [component] = await tx
            .insert(salaryComponents)
            .values({
              organizationId,
              code,
              name,
              type: body.type,
              calculationMethod: body.calculationMethod,
              taxable: body.taxable ?? true,
              statutory: body.statutory ?? false,
              proratable: body.proratable ?? true,
            })
            .returning();
          return Response.json({ success: true, component }, { status: 201 });
        }

        if (body.action === "link_component") {
          if (!body.structureId || !body.componentId) {
            throw new AppError("VALIDATION_ERROR", "Structure and component are required.", 400);
          }
          if (body.fixedAmount !== undefined && (!Number.isFinite(body.fixedAmount) || body.fixedAmount < 0)) {
            throw new AppError("VALIDATION_ERROR", "Fixed amount must be zero or greater.", 400);
          }
          if (body.percentage !== undefined && (!Number.isFinite(body.percentage) || body.percentage < 0 || body.percentage > 100)) {
            throw new AppError("VALIDATION_ERROR", "Percentage must be between 0 and 100.", 400);
          }
          if (body.fixedAmount === undefined && body.percentage === undefined && !body.formulaReference?.trim()) {
            throw new AppError("VALIDATION_ERROR", "Enter a fixed amount, percentage, or formula reference.", 400);
          }
          const [component] = await tx
            .select({ id: salaryComponents.id })
            .from(salaryComponents)
            .where(and(eq(salaryComponents.id, body.componentId), eq(salaryComponents.organizationId, organizationId)));
          const [structure] = await tx
            .select({ id: salaryStructures.id })
            .from(salaryStructures)
            .where(and(eq(salaryStructures.id, body.structureId), eq(salaryStructures.organizationId, organizationId)));
          if (!component || !structure) throw new AppError("NOT_FOUND", "Structure or component was not found.", 404);

          const [existingLink] = await tx
            .select({ id: salaryStructureComponents.id })
            .from(salaryStructureComponents)
            .where(and(
              eq(salaryStructureComponents.organizationId, organizationId),
              eq(salaryStructureComponents.structureId, body.structureId),
              eq(salaryStructureComponents.componentId, body.componentId)
            ));
          if (existingLink) {
            throw new AppError("VALIDATION_ERROR", "This salary component is already linked to the selected structure.", 409);
          }

          const [link] = await tx
            .insert(salaryStructureComponents)
            .values({
              organizationId,
              structureId: body.structureId,
              componentId: body.componentId,
              fixedAmount: body.fixedAmount,
              percentage: body.percentage,
              formulaReference: body.formulaReference?.trim() || null,
              displayOrder: Number.isInteger(body.displayOrder) && (body.displayOrder ?? 0) >= 0 ? body.displayOrder! : 0,
            })
            .returning();
          return Response.json({ success: true, link }, { status: 201 });
        }

        if (body.action === "statutory") {
          const effectiveFrom = body.effectiveFrom?.trim() ?? "";
          const effectiveTo = body.effectiveTo?.trim() || null;
          if (!body.code?.trim() || !body.name?.trim() || !effectiveFrom || !body.configuration) {
            throw new AppError("VALIDATION_ERROR", "Statutory code, name, effective date, and configuration are required.", 400);
          }
          if (!isRealIsoDate(effectiveFrom)) throw new AppError("VALIDATION_ERROR", "Enter a valid Effective from date.", 400);
          if (effectiveTo && !isRealIsoDate(effectiveTo)) throw new AppError("VALIDATION_ERROR", "Enter a valid Effective to date or leave it blank.", 400);
          if (effectiveTo && effectiveTo < effectiveFrom) throw new AppError("VALIDATION_ERROR", "Effective to must be on or after Effective from.", 400);
          const [row] = await tx
            .insert(payrollStatutoryConfigurations)
            .values({
              organizationId,
              code: body.code.trim().toUpperCase(),
              name: body.name.trim(),
              stateCode: body.stateCode?.trim() || null,
              effectiveFrom,
              effectiveTo,
              configuration: JSON.stringify(body.configuration),
              active: true,
            })
            .returning();
          return Response.json({ success: true, statutory: row }, { status: 201 });
        }

        if (body.action === "tax") {
          const effectiveFrom = body.effectiveFrom?.trim() ?? "";
          const effectiveTo = body.effectiveTo?.trim() || null;
          if (!body.regime || !body.financialYear?.trim() || !effectiveFrom || !body.configuration) {
            throw new AppError("VALIDATION_ERROR", "Tax regime, financial year, effective date, and configuration are required.", 400);
          }
          if (!isRealIsoDate(effectiveFrom)) throw new AppError("VALIDATION_ERROR", "Enter a valid Effective from date.", 400);
          if (effectiveTo && !isRealIsoDate(effectiveTo)) throw new AppError("VALIDATION_ERROR", "Enter a valid Effective to date or leave it blank.", 400);
          if (effectiveTo && effectiveTo < effectiveFrom) throw new AppError("VALIDATION_ERROR", "Effective to must be on or after Effective from.", 400);
          const [row] = await tx
            .insert(payrollTaxConfigurations)
            .values({
              organizationId,
              regime: body.regime,
              financialYear: body.financialYear.trim(),
              effectiveFrom,
              effectiveTo,
              configuration: JSON.stringify(body.configuration),
              active: true,
            })
            .returning();
          return Response.json({ success: true, tax: row }, { status: 201 });
        }

        throw new AppError("VALIDATION_ERROR", "Unsupported payroll configuration action.", 400);
      } catch (error) {
        if (error instanceof AppError) throw error;
        return mapPayrollConfigDriverError(error);
      }
    });
  } catch (error) {
    return errorResponse(error);
  }
}
