import { describe, expect, it } from "vitest";
import { can, isSuspendedContext, type Context } from "./policy";

function makeContext(overrides: Partial<Context> = {}): Context {
  return {
    user: {
      id: "u1",
      email: "a@acme.test",
      fullName: "A",
      platformRole: "NONE",
      mustChangePassword: false,
    },
    organization: { id: "o1", name: "Acme", timezone: "Asia/Kolkata" },
    membership: { organizationId: "o1", status: "active" },
    role: { id: "r1", key: "EMPLOYEE" },
    permissions: [],
    isDepartmentManager: false,
    ...overrides,
  };
}

describe("client policy helpers", () => {
  it("denies write permissions for suspended memberships", () => {
    const suspendedCtx = makeContext({
      membership: { organizationId: "o1", status: "suspended" },
      role: { id: "r1", key: "ORGANIZATION_OWNER" },
    });

    expect(isSuspendedContext(suspendedCtx)).toBe(true);
    expect(can(suspendedCtx, "leave.apply")).toBe(false);
    expect(can(suspendedCtx, "attendance.clockin")).toBe(false);
    expect(can(suspendedCtx, "employee.update")).toBe(false);
    expect(can(suspendedCtx, "employee.offboard")).toBe(false);
    expect(can(suspendedCtx, "employee.suspend")).toBe(false);
    expect(can(suspendedCtx, "employee.reactivate")).toBe(false);
  });

  it("allows strictly read-only permissions for suspended memberships according to role", () => {
    const suspendedEmployeeCtx = makeContext({
      membership: { organizationId: "o1", status: "suspended" },
      role: { id: "r1", key: "EMPLOYEE" },
      permissions: [
        "employee.self.read",
        "leave.read",
        "payroll.viewself",
        "attendance.read",
        "notification.read",
        "employee.self.update",
      ],
    });

    expect(can(suspendedEmployeeCtx, "employee.self.read")).toBe(true);
    expect(can(suspendedEmployeeCtx, "leave.read")).toBe(true);
    expect(can(suspendedEmployeeCtx, "payroll.viewself")).toBe(true);
    expect(can(suspendedEmployeeCtx, "attendance.read")).toBe(true);
    expect(can(suspendedEmployeeCtx, "notification.read")).toBe(true);
    expect(can(suspendedEmployeeCtx, "employee.self.update")).toBe(false);
    // Does not grant admin read permissions that Employee does not hold
    expect(can(suspendedEmployeeCtx, "employee.audit.view")).toBe(false);
  });

  it("rejects removed memberships completely", () => {
    const removedCtx = makeContext({
      membership: { organizationId: "o1", status: "removed" },
    });
    expect(isSuspendedContext(removedCtx)).toBe(false);
    expect(can(removedCtx, "employee.self.view")).toBe(false);
  });
});
