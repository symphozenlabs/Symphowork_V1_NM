import { beforeEach, describe, expect, it, vi } from "vitest";
import { employeeHistory, employeeSuspensions } from "$lib/server/schema";

const mocks = vi.hoisted(() => ({
  getEmployeeDetails: vi.fn(),
  isOrganizationOwnerEmployee: vi.fn(),
  processExpiredSuspensions: vi.fn(),
  loggerError: vi.fn(),
  historyRows: [] as Array<Record<string, unknown>>,
  suspensionRows: [] as Array<Record<string, unknown>>,
  tenantReadError: null as unknown,
}));

vi.mock("@/modules/employees/service", () => ({
  getEmployeeDetails: mocks.getEmployeeDetails,
}));
vi.mock("$lib/server/employee-owner", () => ({
  isOrganizationOwnerEmployee: mocks.isOrganizationOwnerEmployee,
}));
vi.mock("@/modules/employees/suspension", () => ({
  processExpiredSuspensions: mocks.processExpiredSuspensions,
}));
vi.mock("$lib/logger", () => ({
  logger: {
    error: mocks.loggerError,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));
vi.mock("$lib/server/tenant-read", () => ({
  tenantRead: async (_c: unknown, fn: (tx: unknown) => Promise<unknown>) => {
    if (mocks.tenantReadError) throw mocks.tenantReadError;
    const tx = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            orderBy: () => {
              if (table === employeeHistory) {
                return Promise.resolve(mocks.historyRows);
              }
              return {
                limit: () => Promise.resolve(mocks.suspensionRows),
              };
            },
          }),
        }),
      }),
    };
    return fn(tx);
  },
}));

import { load } from "./+page.server";

type ProfilePageData = Exclude<Awaited<ReturnType<typeof load>>, void>;

function makeContext(overrides: Record<string, unknown> = {}) {
  return {
    user: {
      id: "user-owner",
      email: "owner@acme.test",
      fullName: "Olivia Owner",
      platformRole: "NONE",
      mustChangePassword: false,
    },
    organization: { id: "org-1", name: "Acme", timezone: "Asia/Kolkata" },
    membership: { organizationId: "org-1", status: "active" },
    role: { id: "role-owner", key: "ORGANIZATION_OWNER" },
    permissions: ["employee.read", "employee.update", "employee.invite", "employee.onboard", "attendance.read"],
    isDepartmentManager: false,
    ...overrides,
  };
}

describe("Employee Profile +page.server.ts load", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tenantReadError = null;
    mocks.historyRows = [];
    mocks.suspensionRows = [];
    mocks.isOrganizationOwnerEmployee.mockResolvedValue(false);
    mocks.processExpiredSuspensions.mockResolvedValue({ processedCount: 0, reactivatedCount: 0, skippedCount: 0 });
    mocks.getEmployeeDetails.mockResolvedValue({
      id: "emp-1",
      organizationId: "org-1",
      userId: "user-emp-1",
      employeeId: "EMP-001",
      displayName: "Neha Sharma",
      status: "active",
    });
  });

  it("loads cleanly when employee has never been suspended (activeSuspension = null)", async () => {
    const data = (await load({
      locals: { context: Promise.resolve(makeContext()) },
      params: { employeeId: "emp-1" },
    } as never)) as ProfilePageData;

    expect(data.employee.displayName).toBe("Neha Sharma");
    expect(data.activeSuspension).toBeNull();
    expect(data.canManageAccess).toBe(true);
    expect(mocks.processExpiredSuspensions).not.toHaveBeenCalled();
  });

  it("loads cleanly when employee has a future active suspension", async () => {
    const future = new Date(Date.now() + 3 * 86_400_000);
    mocks.suspensionRows = [
      {
        id: "susp-1",
        reason: "Audit review",
        suspendedAt: new Date("2026-11-29T10:00:00Z"),
        scheduledReactivationDate: future.toISOString().slice(0, 10),
        scheduledReactivationAt: future,
      },
    ];

    const data = (await load({
      locals: { context: Promise.resolve(makeContext()) },
      params: { employeeId: "emp-1" },
    } as never)) as ProfilePageData;

    expect(data.activeSuspension).toMatchObject({
      id: "susp-1",
      reason: "Audit review",
    });
    expect(mocks.processExpiredSuspensions).not.toHaveBeenCalled();
  });

  it("reconciles due expired suspension and clears activeSuspension on load", async () => {
    const past = new Date(Date.now() - 60_000);
    mocks.suspensionRows = [
      {
        id: "susp-due",
        reason: "Temporary review",
        suspendedAt: new Date(Date.now() - 86_400_000),
        scheduledReactivationDate: past.toISOString().slice(0, 10),
        scheduledReactivationAt: past,
      },
    ];
    mocks.processExpiredSuspensions.mockImplementation(async () => {
      mocks.suspensionRows = [];
      mocks.historyRows = [
        { id: "h1", eventType: "employee_auto_reactivated", createdAt: new Date() },
      ];
      return { processedCount: 1, reactivatedCount: 1, skippedCount: 0 };
    });

    const data = (await load({
      locals: { context: Promise.resolve(makeContext()) },
      params: { employeeId: "emp-1" },
    } as never)) as ProfilePageData;

    expect(mocks.processExpiredSuspensions).toHaveBeenCalledWith({
      organizationId: "org-1",
      employeeId: "emp-1",
    });
    expect(data.activeSuspension).toBeNull();
    expect(data.history).toHaveLength(1);
  });

  it("loads offboarded employees cleanly with canManageAccess disabled", async () => {
    mocks.getEmployeeDetails.mockResolvedValue({
      id: "emp-1",
      organizationId: "org-1",
      userId: "user-emp-1",
      employeeId: "EMP-001",
      displayName: "Neha Sharma",
      status: "exited",
    });
    mocks.historyRows = [{ id: "h-off", eventType: "employee_offboarded", createdAt: new Date() }];

    const data = (await load({
      locals: { context: Promise.resolve(makeContext()) },
      params: { employeeId: "emp-1" },
    } as never)) as ProfilePageData;

    expect(data.employee.status).toBe("exited");
    expect(data.activeSuspension).toBeNull();
    expect(data.canManageAccess).toBe(false);
  });

  it("does NOT mask real database errors (logs diagnostic and rethrows)", async () => {
    const pgErr = Object.assign(new Error('relation "employee_suspensions" does not exist'), {
      code: "42P01",
    });
    mocks.tenantReadError = pgErr;

    await expect(
      load({
        locals: { context: Promise.resolve(makeContext()) },
        params: { employeeId: "emp-1" },
      } as never)
    ).rejects.toThrow(/employee_suspensions/);

    expect(mocks.loggerError).toHaveBeenCalledWith(
      "employee_profile_load_failed",
      expect.objectContaining({
        employeeId: "emp-1",
        organizationId: "org-1",
        errorCode: "42P01",
        migrationMissing: true,
      })
    );
  });
});
