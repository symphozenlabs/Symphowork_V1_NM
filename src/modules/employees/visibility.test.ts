import { describe, expect, it } from "vitest";
import {
  canViewEmployeeDetail,
  canViewEmployeeInDirectory,
  evaluateEmployeeAccountManagement,
  normalizeDirectoryRoleKey,
} from "./visibility";

describe("Employee Visibility Policy", () => {
  const ownerViewer = { userId: "u-owner", roleKey: "ORGANIZATION_OWNER", platformRole: "NONE" };
  const hrAdminViewer = { userId: "u-hr1", roleKey: "HR_ADMIN", platformRole: "NONE" };
  const hrExecViewer = { userId: "u-exec", roleKey: "HR_EXECUTIVE", platformRole: "NONE" };
  const financeViewer = { userId: "u-fin", roleKey: "FINANCE_ADMIN", platformRole: "NONE" };
  const managerViewer = { userId: "u-mgr", roleKey: "MANAGER", platformRole: "NONE" };
  const employeeViewer = { userId: "u-emp", roleKey: "EMPLOYEE", platformRole: "NONE" };

  const ownerTarget = { id: "e-owner", userId: "u-owner", roleKey: "ORGANIZATION_OWNER" };
  const hrAdmin1Target = { id: "e-hr1", userId: "u-hr1", roleKey: "HR_ADMIN" };
  const hrAdmin2Target = { id: "e-hr2", userId: "u-hr2", roleKey: "HR_ADMIN" };
  const unlinkedHrAdminTarget = { id: "e-hr3", userId: null, roleKey: "HR_ADMIN" };
  const hrExecTarget = { id: "e-exec", userId: "u-exec", roleKey: "HR_EXECUTIVE" };
  const financeTarget = { id: "e-fin", userId: "u-fin", roleKey: "FINANCE_ADMIN" };
  const managerTarget = { id: "e-mgr", userId: "u-mgr", roleKey: "MANAGER" };
  const staffTarget = { id: "e-staff", userId: "u-staff", roleKey: "EMPLOYEE" };

  it("normalizes legacy role aliases cleanly", () => {
    expect(normalizeDirectoryRoleKey("ORG_ADMIN")).toBe("ORGANIZATION_OWNER");
    expect(normalizeDirectoryRoleKey("FINANCE_MANAGER")).toBe("FINANCE_ADMIN");
    expect(normalizeDirectoryRoleKey("HR_ADMIN")).toBe("HR_ADMIN");
    expect(normalizeDirectoryRoleKey("  ")).toBeNull();
  });

  it("allows ORGANIZATION_OWNER to see all other employees including HR_ADMIN, excluding self", () => {
    expect(canViewEmployeeInDirectory(ownerViewer, ownerTarget)).toBe(false);
    expect(canViewEmployeeInDirectory(ownerViewer, hrAdmin1Target)).toBe(true);
    expect(canViewEmployeeInDirectory(ownerViewer, unlinkedHrAdminTarget)).toBe(true);
    expect(canViewEmployeeInDirectory(ownerViewer, hrExecTarget)).toBe(true);
    expect(canViewEmployeeInDirectory(ownerViewer, financeTarget)).toBe(true);
    expect(canViewEmployeeInDirectory(ownerViewer, managerTarget)).toBe(true);
    expect(canViewEmployeeInDirectory(ownerViewer, staffTarget)).toBe(true);
  });

  it("restricts HR_ADMIN from seeing Organization Owner, any HR_ADMIN, and self", () => {
    expect(canViewEmployeeInDirectory(hrAdminViewer, ownerTarget)).toBe(false);
    expect(canViewEmployeeInDirectory(hrAdminViewer, hrAdmin1Target)).toBe(false);
    expect(canViewEmployeeInDirectory(hrAdminViewer, hrAdmin2Target)).toBe(false);
    expect(canViewEmployeeInDirectory(hrAdminViewer, unlinkedHrAdminTarget)).toBe(false);

    expect(canViewEmployeeInDirectory(hrAdminViewer, hrExecTarget)).toBe(true);
    expect(canViewEmployeeInDirectory(hrAdminViewer, financeTarget)).toBe(true);
    expect(canViewEmployeeInDirectory(hrAdminViewer, managerTarget)).toBe(true);
    expect(canViewEmployeeInDirectory(hrAdminViewer, staffTarget)).toBe(true);
  });

  it("restricts HR_EXECUTIVE, Finance, Managers, and Employees from seeing Owner, HR_ADMIN, or self", () => {
    for (const viewer of [hrExecViewer, financeViewer, managerViewer, employeeViewer]) {
      expect(canViewEmployeeInDirectory(viewer, ownerTarget)).toBe(false);
      expect(canViewEmployeeInDirectory(viewer, hrAdmin1Target)).toBe(false);
      expect(canViewEmployeeInDirectory(viewer, unlinkedHrAdminTarget)).toBe(false);
      expect(canViewEmployeeInDirectory(viewer, { id: "self", userId: viewer.userId, roleKey: viewer.roleKey })).toBe(
        false
      );
      expect(canViewEmployeeInDirectory(viewer, staffTarget)).toBe(true);
    }
  });

  it("blocks unauthorized direct employee detail URLs for HR_ADMIN and other roles", () => {
    expect(canViewEmployeeDetail(hrAdminViewer, ownerTarget)).toBe(false);
    expect(canViewEmployeeDetail(hrAdminViewer, hrAdmin2Target)).toBe(false);
    expect(canViewEmployeeDetail(hrAdminViewer, hrAdmin1Target)).toBe(false);
    expect(canViewEmployeeDetail(hrAdminViewer, staffTarget)).toBe(true);

    expect(canViewEmployeeDetail(managerViewer, ownerTarget)).toBe(false);
    expect(canViewEmployeeDetail(managerViewer, hrAdmin1Target)).toBe(false);
    expect(canViewEmployeeDetail(managerViewer, managerTarget)).toBe(false);
    expect(canViewEmployeeDetail(managerViewer, staffTarget)).toBe(true);

    expect(canViewEmployeeDetail(ownerViewer, ownerTarget)).toBe(true);
    expect(canViewEmployeeDetail(ownerViewer, hrAdmin1Target)).toBe(true);
  });
});

describe("Employee Account Management Permission Matrix", () => {
  it("allows ORGANIZATION_OWNER to manage HR_ADMIN and regular employees, but never self or Owner", () => {
    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-owner",
        actorRoleKey: "ORGANIZATION_OWNER",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-hr1",
        targetRoleKey: "HR_ADMIN",
        targetPlatformRole: "NONE",
      }).allowed
    ).toBe(true);

    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-owner",
        actorRoleKey: "ORGANIZATION_OWNER",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-emp",
        targetRoleKey: "EMPLOYEE",
        targetPlatformRole: "NONE",
      }).allowed
    ).toBe(true);

    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-owner",
        actorRoleKey: "ORGANIZATION_OWNER",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-owner",
        targetRoleKey: "ORGANIZATION_OWNER",
        targetPlatformRole: "NONE",
      }).allowed
    ).toBe(false);
  });

  it("allows HR_ADMIN to manage regular employees but forbids targeting HR_ADMIN, Owner, self, or platform", () => {
    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-hr1",
        actorRoleKey: "HR_ADMIN",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-emp",
        targetRoleKey: "EMPLOYEE",
        targetPlatformRole: "NONE",
      }).allowed
    ).toBe(true);

    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-hr1",
        actorRoleKey: "HR_ADMIN",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-hr2",
        targetRoleKey: "HR_ADMIN",
        targetPlatformRole: "NONE",
      }).allowed
    ).toBe(false);

    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-hr1",
        actorRoleKey: "HR_ADMIN",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-owner",
        targetRoleKey: "ORGANIZATION_OWNER",
        targetPlatformRole: "NONE",
      }).allowed
    ).toBe(false);

    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-hr1",
        actorRoleKey: "HR_ADMIN",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-hr1",
        targetRoleKey: "HR_ADMIN",
        targetPlatformRole: "NONE",
      }).allowed
    ).toBe(false);

    expect(
      evaluateEmployeeAccountManagement({
        actorUserId: "u-hr1",
        actorRoleKey: "HR_ADMIN",
        actorPlatformRole: "NONE",
        actorMembershipStatus: "active",
        targetUserId: "u-plat",
        targetRoleKey: "EMPLOYEE",
        targetPlatformRole: "PLATFORM_OWNER",
      }).allowed
    ).toBe(false);
  });

  it("forbids HR_EXECUTIVE, FINANCE_ADMIN, MANAGER, and EMPLOYEE from account management", () => {
    for (const actorRoleKey of ["HR_EXECUTIVE", "FINANCE_ADMIN", "MANAGER", "TEAM_LEAD", "EMPLOYEE"]) {
      expect(
        evaluateEmployeeAccountManagement({
          actorUserId: "u-actor",
          actorRoleKey,
          actorPlatformRole: "NONE",
          actorMembershipStatus: "active",
          targetUserId: "u-emp",
          targetRoleKey: "EMPLOYEE",
          targetPlatformRole: "NONE",
        }).allowed
      ).toBe(false);
    }
  });
});
