import { beforeEach, describe, expect, it, vi } from "vitest";
import { employeeHistory, employees, employeeSuspensions, memberships, organizations } from "@/db/schema";

const mockState = vi.hoisted(() => ({
  actor: {
    user: { id: "actor-1", platformRole: "NONE" },
    organization: { id: "org-1", timezone: "Asia/Kolkata" },
    membership: { organizationId: "org-1", status: "active" },
    role: { id: "role-1", key: "ORGANIZATION_OWNER" },
    permissions: ["employee.suspend", "employee.reactivate", "employee.audit.view"],
  },
  orgRow: { id: "org-1", timezone: "Asia/Kolkata" } as Record<string, unknown> | null,
  employeeRow: {
    id: "emp-1",
    organizationId: "org-1",
    userId: "user-1",
    employeeId: "EMP-1",
    displayName: "Employee One",
    status: "active",
  } as Record<string, unknown> | null,
  offboardedHistory: null as Record<string, unknown> | null,
  targetMembership: {
    id: "mem-1",
    status: "active",
    platformRole: "NONE",
    roleKey: "EMPLOYEE",
  } as Record<string, unknown> | null,
  activeSuspension: null as Record<string, unknown> | null,
  isOwnerEmployee: false,
  updates: [] as Array<{ table: unknown; values: unknown }>,
  inserts: [] as Array<{ table: unknown; values: unknown }>,
  audits: [] as unknown[],
  notifications: [] as unknown[],
  authorizeMock: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/modules/tenancy/context", () => ({
  resolveTenantContext: () => Promise.resolve(mockState.actor),
}));
vi.mock("@/modules/tenancy/authorization", () => ({
  authorize: mockState.authorizeMock,
}));
vi.mock("./service", () => ({
  isOrganizationOwnerEmployee: () => Promise.resolve(mockState.isOwnerEmployee),
}));
vi.mock("@/lib/audit", () => ({
  recordAuditInTransaction: (_tx: unknown, entry: unknown) => {
    mockState.audits.push(entry);
    return Promise.resolve();
  },
}));
vi.mock("@/modules/notifications/service", () => ({
  createNotification: (payload: unknown) => {
    mockState.notifications.push(payload);
    return Promise.resolve();
  },
}));
vi.mock("@/db/client", () => ({
  db: {},
  withPlatformTransaction: vi.fn(),
  withTenantTransaction: async (_organizationId: string, callback: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      query: {
        employeeHistory: { findFirst: () => Promise.resolve(mockState.offboardedHistory) },
      },
      select: () => ({
        from: (table: unknown) => ({
          where: () => {
            if (table === organizations) {
              return Promise.resolve(mockState.orgRow ? [mockState.orgRow] : []);
            }
            return {
              limit: () =>
                Promise.resolve(
                  table === employeeHistory
                    ? mockState.offboardedHistory
                      ? [mockState.offboardedHistory]
                      : []
                    : []
                ),
              orderBy: () => ({
                limit: () =>
                  Promise.resolve(mockState.activeSuspension ? [mockState.activeSuspension] : []),
              }),
              for: () => {
                if (table === employees) {
                  return Promise.resolve(mockState.employeeRow ? [mockState.employeeRow] : []);
                }
                if (table === employeeSuspensions) {
                  return Promise.resolve(mockState.activeSuspension ? [mockState.activeSuspension] : []);
                }
                return Promise.resolve([]);
              },
            };
          },
          innerJoin: () => ({
            innerJoin: () => ({
              where: () => ({
                for: () => Promise.resolve(mockState.targetMembership ? [mockState.targetMembership] : []),
              }),
            }),
          }),
        }),
      }),
      update: (table: unknown) => ({
        set: (values: unknown) => {
          mockState.updates.push({ table, values });
          return {
            where: () => ({
              returning: () =>
                Promise.resolve([{ id: "susp-1", status: (values as Record<string, unknown>).status }]),
            }),
          };
        },
      }),
      insert: (table: unknown) => ({
        values: (values: unknown) => {
          mockState.inserts.push({ table, values });
          return {
            returning: () =>
              Promise.resolve([
                {
                  id: "susp-1",
                  ...(values as Record<string, unknown>),
                },
              ]),
          };
        },
      }),
    };
    return callback(tx);
  },
}));

import { isOrganizationOwnerContext, listOwnerEmployeeLifecycleAudit } from "./lifecycle-audit";
import { manualReactivateEmployee, suspendEmployee, validateFutureReactivationDate } from "./suspension";

function futureDateInOrgTz(daysAhead = 5) {
  const target = new Date(Date.now() + daysAhead * 86_400_000);
  return target.toISOString().slice(0, 10);
}

describe("validateFutureReactivationDate", () => {
  it("accepts a valid future date and computes org-timezone midnight UTC timestamp", () => {
    // 2026-06-15 10:00 UTC is already 2026-06-15 15:30 IST in Asia/Kolkata
    const now = new Date("2026-06-15T10:00:00Z");
    const result = validateFutureReactivationDate("2026-06-16", "Asia/Kolkata", now);
    expect(result.scheduledReactivationDate).toBe("2026-06-16");
    // 2026-06-16 00:00:00 IST is 2026-06-15T18:30:00.000Z
    expect(result.scheduledReactivationAt.toISOString()).toBe("2026-06-15T18:30:00.000Z");
    expect(result.timezone).toBe("Asia/Kolkata");
  });

  it("rejects today or past dates in organization timezone", () => {
    // At 2026-06-15T20:00:00Z it is 2026-06-16T01:30:00+05:30 in Asia/Kolkata!
    const now = new Date("2026-06-15T20:00:00Z");
    expect(() => validateFutureReactivationDate("2026-06-16", "Asia/Kolkata", now)).toThrowError(
      /future date after 2026-06-16/i
    );
    expect(() => validateFutureReactivationDate("2026-06-15", "Asia/Kolkata", now)).toThrowError(/future date/i);
  });

  it("rejects malformed or impossible calendar dates", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    expect(() => validateFutureReactivationDate("not-a-date", "UTC", now)).toThrowError(/YYYY-MM-DD/);
    expect(() => validateFutureReactivationDate("2026-02-30", "UTC", now)).toThrowError(/valid calendar date/);
  });
});

describe("suspendEmployee & manualReactivateEmployee", () => {
  beforeEach(() => {
    mockState.actor = {
      user: { id: "actor-1", platformRole: "NONE" },
      organization: { id: "org-1", timezone: "Asia/Kolkata" },
      membership: { organizationId: "org-1", status: "active" },
      role: { id: "role-1", key: "ORGANIZATION_OWNER" },
      permissions: ["employee.suspend", "employee.reactivate", "employee.audit.view"],
    };
    mockState.orgRow = { id: "org-1", timezone: "Asia/Kolkata" };
    mockState.employeeRow = {
      id: "emp-1",
      organizationId: "org-1",
      userId: "user-1",
      employeeId: "EMP-1",
      displayName: "Employee One",
      status: "active",
    };
    mockState.offboardedHistory = null;
    mockState.targetMembership = {
      id: "mem-1",
      status: "active",
      platformRole: "NONE",
      roleKey: "EMPLOYEE",
    };
    mockState.activeSuspension = null;
    mockState.isOwnerEmployee = false;
    mockState.updates = [];
    mockState.inserts = [];
    mockState.audits = [];
    mockState.notifications = [];
  });

  it("allows HR_ADMIN to suspend an active employee with mandatory reason and future date", async () => {
    mockState.actor.role = { id: "role-hr", key: "HR_ADMIN" };
    const reactivationDate = futureDateInOrgTz(7);
    const result = await suspendEmployee("emp-1", {
      reason: "  Pending internal compliance review  ",
      reactivationDate,
    });

    expect(result.suspension.status).toBe("active");
    expect(mockState.updates).toContainEqual({
      table: memberships,
      values: expect.objectContaining({ status: "suspended" }),
    });
    expect(mockState.inserts).toContainEqual({
      table: employeeSuspensions,
      values: expect.objectContaining({
        organizationId: "org-1",
        employeeId: "emp-1",
        reason: "Pending internal compliance review",
        scheduledReactivationDate: reactivationDate,
        status: "active",
      }),
    });
    expect(mockState.inserts).toContainEqual({
      table: employeeHistory,
      values: expect.objectContaining({
        eventType: "employee_suspended",
        reason: "Pending internal compliance review",
      }),
    });
    expect(mockState.audits).toHaveLength(1);
    expect(mockState.notifications).toHaveLength(1);
  });

  it.each(["HR_EXECUTIVE", "EMPLOYEE", "FINANCE_ADMIN", "MANAGER"])(
    "forbids %s from suspending or reactivating employees",
    async (roleKey) => {
      mockState.actor.role = { id: "role-x", key: roleKey };
      await expect(
        suspendEmployee("emp-1", { reason: "Test", reactivationDate: futureDateInOrgTz(3) })
      ).rejects.toMatchObject({ status: 403 });
      await expect(manualReactivateEmployee("emp-1", { reason: "Test" })).rejects.toMatchObject({
        status: 403,
      });
    }
  );

  it("rejects empty suspension reason and exited/offboarded/owner/self targets", async () => {
    await expect(
      suspendEmployee("emp-1", { reason: "   ", reactivationDate: futureDateInOrgTz(3) })
    ).rejects.toMatchObject({ status: 400, code: "VALIDATION_ERROR" });

    mockState.employeeRow = { ...mockState.employeeRow, status: "exited" };
    await expect(
      suspendEmployee("emp-1", { reason: "Exit", reactivationDate: futureDateInOrgTz(3) })
    ).rejects.toMatchObject({ status: 409 });

    mockState.employeeRow = { ...mockState.employeeRow, status: "active", userId: "actor-1" };
    await expect(
      suspendEmployee("emp-1", { reason: "Self", reactivationDate: futureDateInOrgTz(3) })
    ).rejects.toMatchObject({ status: 403 });
  });

  it("prevents reactivating an exited employee even with manualReactivateEmployee", async () => {
    mockState.employeeRow = { ...mockState.employeeRow, status: "exited" };
    await expect(manualReactivateEmployee("emp-1")).rejects.toMatchObject({ status: 409 });
  });
});

describe("Owner-only lifecycle audit guard", () => {
  it("grants access only to active non-platform ORGANIZATION_OWNER/ORG_ADMIN", async () => {
    expect(
      isOrganizationOwnerContext({
        user: { platformRole: "NONE" },
        organization: { id: "org-1" },
        membership: { organizationId: "org-1", status: "active" },
        role: { key: "ORGANIZATION_OWNER" },
      })
    ).toBe(true);

    for (const roleKey of ["HR_ADMIN", "HR_EXECUTIVE", "FINANCE_ADMIN", "MANAGER", "EMPLOYEE"]) {
      mockState.actor.role = { id: "r", key: roleKey };
      await expect(listOwnerEmployeeLifecycleAudit()).rejects.toMatchObject({ status: 403 });
    }
  });
});
