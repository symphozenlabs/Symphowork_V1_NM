import { beforeEach, describe, expect, it, vi } from "vitest";
import { employeeHistory, employees, employeeSuspensions, invitations, memberships, sessions } from "@/db/schema";

const f = vi.hoisted(() => ({
  actor: {
    user: { id: "actor", platformRole: "NONE" },
    organization: { id: "org-1", timezone: "UTC" },
    membership: { organizationId: "org-1", status: "active" },
    role: { id: "role-1", key: "ORGANIZATION_OWNER" },
    permissions: ["employee.offboard"],
  },
  employee: {
    id: "employee-b",
    organizationId: "org-1",
    userId: "user-b",
    employeeId: "EMP-B",
    displayName: "Employee B",
    status: "active",
  } as Record<string, unknown> | null,
  owner: false,
  target: { id: "membership-b", status: "active", platformRole: "NONE", roleKey: "EMPLOYEE" } as Record<
    string,
    unknown
  > | null,
  audited: null as Record<string, unknown> | null,
  updates: [] as Array<{ table: unknown; values: unknown }>,
  inserts: [] as Array<{ table: unknown; values: unknown }>,
  deletes: [] as unknown[],
  audits: [] as unknown[],
  authorizeMock: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/modules/tenancy/context", () => ({
  resolveTenantContext: () => Promise.resolve(f.actor),
}));
vi.mock("@/modules/tenancy/authorization", () => ({
  authorize: f.authorizeMock,
}));
vi.mock("./service", () => ({
  isOrganizationOwnerEmployee: () => Promise.resolve(f.owner),
}));
vi.mock("@/lib/audit", () => ({
  recordAuditInTransaction: (_tx: unknown, entry: unknown) => {
    f.audits.push(entry);
    return Promise.resolve();
  },
}));
vi.mock("@/db/client", () => ({
  withTenantTransaction: async (_organizationId: string, callback: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      query: {
        employeeHistory: { findFirst: () => Promise.resolve(f.audited) },
      },
      select: () => ({
        from: (table: unknown) => {
          const base = {
            where: () => ({
              for: () =>
                Promise.resolve(table === employees ? (f.employee ? [f.employee] : []) : []),
            }),
            innerJoin: () => ({
              innerJoin: () => ({
                where: () => ({
                  for: () => Promise.resolve(f.target ? [f.target] : []),
                }),
              }),
            }),
          };
          return base;
        },
      }),
      update: (table: unknown) => ({
        set: (values: unknown) => {
          f.updates.push({ table, values });
          return {
            where: () => ({
              returning: () => Promise.resolve([{ id: "invite-1" }]),
            }),
          };
        },
      }),
      delete: (table: unknown) => {
        f.deletes.push(table);
        return {
          where: () => ({
            returning: () => Promise.resolve([{ id: "session-1" }]),
          }),
        };
      },
      insert: (table: unknown) => ({
        values: (values: unknown) => {
          f.inserts.push({ table, values });
          return Promise.resolve();
        },
      }),
    };
    return callback(tx);
  },
}));

import { offboardEmployee } from "./offboarding";

describe("offboardEmployee", () => {
  beforeEach(() => {
    f.actor = {
      user: { id: "actor", platformRole: "NONE" },
      organization: { id: "org-1", timezone: "UTC" },
      membership: { organizationId: "org-1", status: "active" },
      role: { id: "role-1", key: "ORGANIZATION_OWNER" },
      permissions: ["employee.offboard"],
    };
    f.employee = {
      id: "employee-b",
      organizationId: "org-1",
      userId: "user-b",
      employeeId: "EMP-B",
      displayName: "Employee B",
      status: "active",
    };
    f.owner = false;
    f.target = { id: "membership-b", status: "active", platformRole: "NONE", roleKey: "EMPLOYEE" };
    f.audited = null;
    f.updates = [];
    f.inserts = [];
    f.deletes = [];
    f.audits = [];
    f.authorizeMock.mockReset();
    f.authorizeMock.mockResolvedValue(true);
  });

  it("allows ORGANIZATION_OWNER and HR_ADMIN to offboard with mandatory reason and preserves records", async () => {
    for (const roleKey of ["ORGANIZATION_OWNER", "HR_ADMIN"]) {
      f.actor.role = { id: `role-${roleKey}`, key: roleKey };
      f.updates = [];
      f.inserts = [];
      f.deletes = [];
      f.audits = [];

      const result = await offboardEmployee("employee-b", { reason: "  End of fixed-term contract  " });
      expect(result.alreadyOffboarded).toBe(false);
      expect(result.revokedSessions).toBe(1);
      expect(result.revokedInvitations).toBe(1);
      expect(f.updates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: memberships,
            values: expect.objectContaining({ status: "removed" }),
          }),
          expect.objectContaining({
            table: invitations,
            values: expect.objectContaining({ status: "revoked" }),
          }),
          expect.objectContaining({
            table: employeeSuspensions,
            values: expect.objectContaining({
              status: "offboarded",
              reactivationType: "offboarded",
              reactivationReason: "End of fixed-term contract",
            }),
          }),
          expect.objectContaining({
            table: employees,
            values: expect.objectContaining({ status: "exited" }),
          }),
        ])
      );
      expect(f.deletes).toEqual([sessions]);
      expect(f.deletes).not.toContain(employees);
      expect(f.inserts).toContainEqual({
        table: employeeHistory,
        values: expect.objectContaining({
          employeeId: "employee-b",
          actorUserId: "actor",
          eventType: "employee_offboarded",
          reason: "End of fixed-term contract",
        }),
      });
      expect(f.audits).toHaveLength(1);
      expect(f.audits[0]).toEqual(
        expect.objectContaining({
          organizationId: "org-1",
          actorUserId: "actor",
          action: "employee_offboarded",
          resource: "employee",
          resourceId: "employee-b",
          metadata: expect.objectContaining({
            reason: "End of fixed-term contract",
            employeeName: "Employee B",
          }),
        })
      );
    }
  });

  it("rejects empty or whitespace-only offboarding reason", async () => {
    await expect(offboardEmployee("employee-b", { reason: "   " })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      status: 400,
    });
    await expect(offboardEmployee("employee-b")).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      status: 400,
    });
    expect(f.updates).toHaveLength(0);
  });

  it.each(["HR_EXECUTIVE", "EMPLOYEE", "FINANCE_ADMIN", "MANAGER"])(
    "rejects non-privileged role %s with 403",
    async (key) => {
      f.actor.role = { id: "role-x", key };
      await expect(offboardEmployee("employee-b", { reason: "Exit" })).rejects.toMatchObject({ status: 403 });
      expect(f.updates).toHaveLength(0);
    }
  );

  it("rejects self-offboarding, Organization Owner records, and platform accounts", async () => {
    f.employee = { ...f.employee, userId: "actor" };
    await expect(offboardEmployee("employee-b", { reason: "Self" })).rejects.toMatchObject({ status: 403 });

    f.employee = { ...f.employee, userId: "user-b" };
    f.owner = true;
    await expect(offboardEmployee("employee-b", { reason: "Owner" })).rejects.toMatchObject({ status: 403 });

    f.owner = false;
    f.target = { id: "membership-b", status: "active", platformRole: "PLATFORM_OWNER", roleKey: "EMPLOYEE" };
    await expect(offboardEmployee("employee-b", { reason: "Platform" })).rejects.toMatchObject({ status: 403 });

    expect(f.updates).toHaveLength(0);
    expect(f.deletes).toHaveLength(0);
  });

  it("returns 404 when target employee does not belong to current organization", async () => {
    f.employee = null;
    await expect(offboardEmployee("employee-other-org", { reason: "Exit" })).rejects.toMatchObject({
      status: 404,
      code: "NOT_FOUND",
    });
  });

  it("stays idempotent without duplicate audit/history entries when already offboarded", async () => {
    f.employee = { ...f.employee, status: "exited" };
    f.audited = { id: "history-1" };
    const result = await offboardEmployee("employee-b", { reason: "Repeated submit" });
    expect(result.alreadyOffboarded).toBe(true);
    expect(f.inserts).toHaveLength(0);
    expect(f.audits).toHaveLength(0);
  });
});
