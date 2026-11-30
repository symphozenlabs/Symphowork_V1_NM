import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  sessionUsers: [] as Array<Record<string, unknown>>,
  memberships: [] as Array<Record<string, unknown>>,
  suspensions: [] as Array<Record<string, unknown>>,
  processExpiredMock: vi.fn(),
}));

vi.mock("./database", () => ({
  database: () => ({
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: () => Promise.resolve(state.sessionUsers),
          }),
        }),
      }),
    }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        execute: vi.fn(),
        select: () => ({
          from: () => ({
            innerJoin: () => ({
              where: () => Promise.resolve(state.memberships),
            }),
            where: () => ({
              orderBy: () => ({
                limit: () => Promise.resolve(state.suspensions),
              }),
            }),
          }),
        }),
      };
      return cb(tx);
    },
  }),
}));

vi.mock("@/modules/employees/suspension", () => ({
  processExpiredSuspensions: state.processExpiredMock,
}));

import { resolveAccountStatusForSession } from "./account-status";

describe("resolveAccountStatusForSession (multi-org and status prioritization)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.sessionUsers = [
      {
        id: "u-1",
        email: "user@acme.test",
        fullName: "Test User",
        platformRole: "NONE",
        mustChangePassword: false,
      },
    ];
    state.memberships = [];
    state.suspensions = [];
    state.processExpiredMock.mockResolvedValue({ processedCount: 0, reactivatedCount: 0, skippedCount: 0 });
  });

  it("returns null when token is missing or user session is not found / disabled", async () => {
    expect(await resolveAccountStatusForSession(undefined)).toBeNull();
    state.sessionUsers = [];
    expect(await resolveAccountStatusForSession("valid-token")).toBeNull();
  });

  it("prioritizes an active organization membership over removed or suspended memberships", async () => {
    state.memberships = [
      {
        membershipStatus: "removed",
        membershipUpdatedAt: new Date("2026-11-10T00:00:00Z"),
        organizationId: "org-old",
        organizationName: "Old Offboarded Org",
        organizationStatus: "active",
        organizationTimezone: "UTC",
      },
      {
        membershipStatus: "suspended",
        membershipUpdatedAt: new Date("2026-11-15T00:00:00Z"),
        organizationId: "org-susp",
        organizationName: "Suspended Org",
        organizationStatus: "active",
        organizationTimezone: "UTC",
      },
      {
        membershipStatus: "active",
        membershipUpdatedAt: new Date("2026-11-20T00:00:00Z"),
        organizationId: "org-active",
        organizationName: "Active Org",
        organizationStatus: "active",
        organizationTimezone: "Asia/Kolkata",
      },
    ];

    const status = await resolveAccountStatusForSession("valid-token");
    expect(status).toMatchObject({
      kind: "active",
      organization: { id: "org-active", name: "Active Org" },
    });
  });

  it("returns offboarded with latest removed organization name when no active or suspended membership exists", async () => {
    state.memberships = [
      {
        membershipStatus: "removed",
        membershipUpdatedAt: new Date("2026-11-01T00:00:00Z"),
        organizationId: "org-1",
        organizationName: "Earlier Org",
        organizationStatus: "active",
        organizationTimezone: "UTC",
      },
      {
        membershipStatus: "removed",
        membershipUpdatedAt: new Date("2026-11-20T00:00:00Z"),
        organizationId: "org-2",
        organizationName: "Acme Corp",
        organizationStatus: "active",
        organizationTimezone: "UTC",
      },
    ];

    const status = await resolveAccountStatusForSession("valid-token");
    expect(status).toMatchObject({
      kind: "offboarded",
      organization: { id: "org-2", name: "Acme Corp" },
    });
  });

  it("returns suspended details and triggers expiry reconciliation when scheduled reactivation has passed", async () => {
    const past = new Date(Date.now() - 60_000);
    state.memberships = [
      {
        membershipStatus: "suspended",
        membershipUpdatedAt: new Date("2026-11-20T00:00:00Z"),
        organizationId: "org-susp",
        organizationName: "Acme Corp",
        organizationStatus: "active",
        organizationTimezone: "Asia/Kolkata",
      },
    ];
    state.suspensions = [
      {
        id: "susp-1",
        reason: "Audit check",
        suspendedAt: new Date("2026-11-19T10:00:00Z"),
        scheduledReactivationDate: "2026-11-20",
        scheduledReactivationAt: past,
      },
    ];
    state.processExpiredMock.mockResolvedValueOnce({
      processedCount: 1,
      reactivatedCount: 1,
      skippedCount: 0,
    });

    const status = await resolveAccountStatusForSession("valid-token");
    expect(state.processExpiredMock).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "org-susp", userId: "u-1" })
    );
    expect(status).toMatchObject({
      kind: "active",
      organization: { id: "org-susp", name: "Acme Corp" },
    });
  });
});
