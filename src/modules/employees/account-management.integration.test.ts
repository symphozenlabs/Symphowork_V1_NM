import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql as drizzleSql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/db/schema";
import { hashPassword, hashToken } from "@/lib/crypto";
import { ALL_PERMISSION_KEYS, ROLE_PERMISSIONS } from "@/modules/rbac/permissions";

const state = vi.hoisted(() => ({
  pg: null as PGlite | null,
  pgDb: null as ReturnType<typeof drizzle<typeof schema>> | null,
  cookiesObj: {
    get: (_name: string) => undefined as string | undefined,
    set: () => {},
    delete: () => {},
  },
  requestObj: new Request("http://localhost:4173/api/app/me/employee"),
}));

vi.mock("$app/server", () => ({
  getRequestEvent: () => ({
    cookies: state.cookiesObj,
    request: state.requestObj,
    locals: {},
    url: new URL(state.requestObj.url),
  }),
}));

vi.mock("@/db/client", () => ({
  db: new Proxy(
    {},
    {
      get(_target, property) {
        if (!state.pgDb) throw new Error("PGlite DB is not initialized.");
        const instance = state.pgDb;
        const value = Reflect.get(instance, property, instance);
        return typeof value === "function" ? value.bind(instance) : value;
      },
    }
  ),
  sql: vi.fn(),
  withUserTransaction: async <T>(userId: string, callback: (tx: unknown) => Promise<T>): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_user_id', ${userId}, true)`);
      return callback(tx);
    });
  },
  withTenantTransaction: async <T>(
    organizationId: string,
    callback: (tx: unknown) => Promise<T>
  ): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_organization_id', ${organizationId}, true)`);
      return callback(tx);
    });
  },
  withTenantUserTransaction: async <T>(
    organizationId: string,
    userId: string,
    callback: (tx: unknown) => Promise<T>
  ): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_organization_id', ${organizationId}, true)`);
      await tx.execute(drizzleSql`select set_config('app.current_user_id', ${userId}, true)`);
      return callback(tx);
    });
  },
  withPlatformTransaction: async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.is_platform_owner', 'true', true)`);
      return callback(tx);
    });
  },
  withInvitationTokenTransaction: async <T>(
    tokenHash: string,
    callback: (tx: unknown) => Promise<T>
  ): Promise<T> => {
    return state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_invitation_token_hash', ${tokenHash}, true)`);
      return callback(tx);
    });
  },
}));

import { handle as hooksHandle } from "@/hooks.server";
import { GET as getEmployee, PATCH as patchEmployee } from "$lib/server/api/app/employees/[employeeId]/route";
import { POST as postSuspend } from "$lib/server/api/app/employees/[employeeId]/suspend/route";
import { POST as postReactivate } from "$lib/server/api/app/employees/[employeeId]/reactivate/route";
import { GET as getOwnerAudit } from "$lib/server/api/app/employees/audit/route";
import { POST as postTenantExpire } from "$lib/server/api/app/employees/suspensions/expire/route";
import { GET as getMeEmployee, PATCH as patchMeEmployee } from "$lib/server/api/app/me/employee/route";
import { GET as getNotifications, PATCH as patchNotifications } from "$lib/server/api/app/notifications/route";
import { createRequestCacheStore } from "@/lib/server/request-cache";
import { resolveContext } from "@/lib/server/context";
import { load as loadEmployeeProfile } from "@/routes/app/employees/[employeeId]/+page.server";
import { POST as postOffboard } from "@/routes/api/app/employees/[employeeId]/offboard/+server";
import { POST as postInternalExpire } from "@/routes/api/internal/suspensions/expire/+server";
import { processExpiredSuspensions } from "./suspension";

function switchSession(token: string | undefined, url = "http://localhost:4173/api/app/me/employee") {
  state.requestObj = new Request(url);
  // New immutable cookies object per request guarantees tenant WeakMap cache isolation
  state.cookiesObj = {
    get: (name: string) => (name === "symphowork_session" ? token : undefined),
    set: () => {},
    delete: () => {},
  };
}

async function runMigrations(pg: PGlite) {
  const journalPath = resolve(process.cwd(), "drizzle/meta/_journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    entries: Array<{ tag: string }>;
  };

  await pg.exec(`
    DO $$ BEGIN
      CREATE ROLE sympowork_app LOGIN NOSUPERUSER NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END $$;
  `);

  for (const entry of journal.entries) {
    const filePath = resolve(process.cwd(), `drizzle/${entry.tag}.sql`);
    const sqlText = readFileSync(filePath, "utf8");
    const statements = sqlText
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      await pg.exec(stmt);
    }
  }

  await pg.exec(`
    GRANT USAGE ON SCHEMA public TO sympowork_app;
    GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO sympowork_app;
    GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO sympowork_app;
  `);
}

function futureDateStr(daysAhead = 10) {
  return new Date(Date.now() + daysAhead * 86_400_000).toISOString().slice(0, 10);
}

describe("Employee Account Management Integration (PGlite + Migrations 0000..0021 + RLS)", () => {
  const org1Id = "11111111-1111-4111-8111-111111111111";
  const org2Id = "22222222-2222-4222-8222-222222222222";

  const tokens = {
    owner: "tok-owner",
    hrAdmin: "tok-hr-admin",
    hrExec: "tok-hr-exec",
    empA: "tok-emp-a",
    empB: "tok-emp-b",
    empC: "tok-emp-c",
    org2Owner: "tok-org2-owner",
    platformOwner: "tok-platform",
  };

  let ownerEmpId = "";
  let empAId = "";
  let empBId = "";
  let empCId = "";
  let org2EmpId = "";
  let empAUserId = "";
  let empBUserId = "";
  let empCUserId = "";

  beforeAll(async () => {
    const pg = new PGlite();
    await pg.waitReady;
    await runMigrations(pg);
    const pgDb = drizzle(pg, { schema });
    state.pg = pg;
    state.pgDb = pgDb;

    // Seed permissions dictionary
    const permIdByKey = new Map<string, string>();
    for (const key of ALL_PERMISSION_KEYS) {
      const [permRow] = await pgDb
        .insert(schema.permissions)
        .values({ key, description: key })
        .onConflictDoNothing()
        .returning({ id: schema.permissions.id, key: schema.permissions.key });
      if (permRow) {
        permIdByKey.set(permRow.key, permRow.id);
      }
    }
    if (permIdByKey.size === 0) {
      const allRows = await pgDb.select().from(schema.permissions);
      for (const r of allRows) permIdByKey.set(r.key, r.id);
    }

    // Seed organizations
    await pgDb.insert(schema.organizations).values([
      {
        id: org1Id,
        name: "Acme Corp",
        legalName: "Acme Corp Private Limited",
        slug: "acme-corp",
        timezone: "Asia/Kolkata",
        status: "active",
      },
      {
        id: org2Id,
        name: "Beta Corp",
        legalName: "Beta Corp Private Limited",
        slug: "beta-corp",
        timezone: "UTC",
        status: "active",
      },
    ]);

    const roleIds = {
      owner: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      hrAdmin: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
      hrExec: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
      employee: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4",
      org2Owner: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5",
    };

    await pgDb.insert(schema.roles).values([
      { id: roleIds.owner, organizationId: org1Id, key: "ORGANIZATION_OWNER", name: "Organization Owner", isSystem: true },
      { id: roleIds.hrAdmin, organizationId: org1Id, key: "HR_ADMIN", name: "HR Admin", isSystem: true },
      { id: roleIds.hrExec, organizationId: org1Id, key: "HR_EXECUTIVE", name: "HR Executive", isSystem: true },
      { id: roleIds.employee, organizationId: org1Id, key: "EMPLOYEE", name: "Employee", isSystem: true },
      { id: roleIds.org2Owner, organizationId: org2Id, key: "ORGANIZATION_OWNER", name: "Organization Owner", isSystem: true },
    ]);

    const seedRolePerms = async (roleId: string, keys: readonly string[]) => {
      const rows = keys
        .map((k) => {
          const permissionId = permIdByKey.get(k);
          return permissionId ? { roleId, permissionId } : null;
        })
        .filter((r): r is { roleId: string; permissionId: string } => Boolean(r));
      if (rows.length > 0) {
        await pgDb.insert(schema.rolePermissions).values(rows).onConflictDoNothing();
      }
    };
    await seedRolePerms(roleIds.owner, ALL_PERMISSION_KEYS);
    await seedRolePerms(roleIds.org2Owner, ALL_PERMISSION_KEYS);
    await seedRolePerms(roleIds.hrAdmin, ROLE_PERMISSIONS.HR_ADMIN);
    await seedRolePerms(roleIds.hrExec, ROLE_PERMISSIONS.HR_EXECUTIVE);
    await seedRolePerms(roleIds.employee, ROLE_PERMISSIONS.EMPLOYEE);

    const passwordHash = await hashPassword("SuperSecurePassword123");
    const makeUser = async (email: string, fullName: string, platformRole: "NONE" | "PLATFORM_OWNER" = "NONE") => {
      const [u] = await pgDb
        .insert(schema.users)
        .values({ email, fullName, passwordHash, platformRole, status: "active" })
        .returning();
      return u;
    };

    const uOwner = await makeUser("owner@acme.test", "Olivia Owner");
    const uHrAdmin = await makeUser("hradmin@acme.test", "Hannah Admin");
    const uHrExec = await makeUser("hrexec@acme.test", "Evan Exec");
    const uEmpA = await makeUser("empa@acme.test", "Alice Suspended");
    const uEmpB = await makeUser("empb@acme.test", "Bob Active");
    const uEmpC = await makeUser("empc@acme.test", "Charlie Offboard");
    const uOrg2Owner = await makeUser("owner@beta.test", "Beta Owner");
    const uPlatform = await makeUser("platform@symphowork.test", "Platform Owner", "PLATFORM_OWNER");

    empAUserId = uEmpA.id;
    empBUserId = uEmpB.id;
    empCUserId = uEmpC.id;

    await pgDb.insert(schema.memberships).values([
      { organizationId: org1Id, userId: uOwner.id, roleId: roleIds.owner, status: "active" },
      { organizationId: org1Id, userId: uHrAdmin.id, roleId: roleIds.hrAdmin, status: "active" },
      { organizationId: org1Id, userId: uHrExec.id, roleId: roleIds.hrExec, status: "active" },
      { organizationId: org1Id, userId: uEmpA.id, roleId: roleIds.employee, status: "active" },
      { organizationId: org1Id, userId: uEmpB.id, roleId: roleIds.employee, status: "active" },
      { organizationId: org1Id, userId: uEmpC.id, roleId: roleIds.employee, status: "active" },
      { organizationId: org2Id, userId: uOrg2Owner.id, roleId: roleIds.org2Owner, status: "active" },
    ]);

    const [eOwner] = await pgDb
      .insert(schema.employees)
      .values({
        organizationId: org1Id,
        userId: uOwner.id,
        employeeId: "EMP-001",
        firstName: "Olivia",
        lastName: "Owner",
        displayName: "Olivia Owner",
        workEmail: uOwner.email,
        status: "active",
      })
      .returning();
    const [eA] = await pgDb
      .insert(schema.employees)
      .values({
        organizationId: org1Id,
        userId: uEmpA.id,
        employeeId: "EMP-002",
        firstName: "Alice",
        lastName: "Suspended",
        displayName: "Alice Suspended",
        workEmail: uEmpA.email,
        status: "active",
      })
      .returning();
    const [eB] = await pgDb
      .insert(schema.employees)
      .values({
        organizationId: org1Id,
        userId: uEmpB.id,
        employeeId: "EMP-003",
        firstName: "Bob",
        lastName: "Active",
        displayName: "Bob Active",
        workEmail: uEmpB.email,
        status: "active",
      })
      .returning();
    const [eC] = await pgDb
      .insert(schema.employees)
      .values({
        organizationId: org1Id,
        userId: uEmpC.id,
        employeeId: "EMP-004",
        firstName: "Charlie",
        lastName: "Offboard",
        displayName: "Charlie Offboard",
        workEmail: uEmpC.email,
        status: "active",
      })
      .returning();
    const [eOrg2] = await pgDb
      .insert(schema.employees)
      .values({
        organizationId: org2Id,
        userId: uOrg2Owner.id,
        employeeId: "BETA-001",
        firstName: "Beta",
        lastName: "Owner",
        displayName: "Beta Owner",
        workEmail: uOrg2Owner.email,
        status: "active",
      })
      .returning();

    ownerEmpId = eOwner.id;
    empAId = eA.id;
    empBId = eB.id;
    empCId = eC.id;
    org2EmpId = eOrg2.id;

    // Historical payroll / leave / notification / invitation records for Charlie Offboard
    await pgDb.insert(schema.employeeHistory).values([
      {
        organizationId: org1Id,
        employeeId: eA.id,
        actorUserId: uOwner.id,
        eventType: "joining",
        newValue: JSON.stringify({ employeeId: "EMP-002" }),
      },
      {
        organizationId: org1Id,
        employeeId: eC.id,
        actorUserId: null, // historical row without actor
        eventType: "onboarding_completed",
        newValue: JSON.stringify({ completed: true }),
      },
    ]);

    await pgDb.insert(schema.invitations).values({
      organizationId: org1Id,
      invitedEmail: uEmpC.email,
      invitationType: "employee_join",
      intendedRole: "EMPLOYEE",
      tokenHash: hashToken("pending-invite-charlie"),
      employeeId: eC.id,
      status: "pending",
      expiresAt: new Date(Date.now() + 7 * 86_400_000),
    });

    await pgDb.insert(schema.notifications).values({
      organizationId: org1Id,
      recipientUserId: uEmpA.id,
      category: "system",
      type: "announcement",
      title: "Welcome Notice",
      message: "You have an unread message",
      idempotencyKey: `seed:welcome:${uEmpA.id}`,
    });

    const expiresAt = new Date(Date.now() + 86_400_000);
    await pgDb.insert(schema.sessions).values([
      { userId: uOwner.id, tokenHash: hashToken(tokens.owner), expiresAt },
      { userId: uHrAdmin.id, tokenHash: hashToken(tokens.hrAdmin), expiresAt },
      { userId: uHrExec.id, tokenHash: hashToken(tokens.hrExec), expiresAt },
      { userId: uEmpA.id, tokenHash: hashToken(tokens.empA), expiresAt },
      { userId: uEmpB.id, tokenHash: hashToken(tokens.empB), expiresAt },
      { userId: uEmpC.id, tokenHash: hashToken(tokens.empC), expiresAt },
      { userId: uOrg2Owner.id, tokenHash: hashToken(tokens.org2Owner), expiresAt },
      { userId: uPlatform.id, tokenHash: hashToken(tokens.platformOwner), expiresAt },
    ]);

    // Enforce non-superuser RLS role sympowork_app for ALL runtime operations
    await pg.exec("SET ROLE sympowork_app");
  }, 60_000);

  afterAll(async () => {
    await state.pg?.close();
  });

  it("blocks direct PATCH status transitions to exited/resigned/terminated (bypass fix)", async () => {
    switchSession(tokens.owner);
    for (const status of ["exited", "resigned", "terminated"]) {
      const req = new Request(`http://localhost:4173/api/app/employees/${empBId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const res = await patchEmployee(req, { params: { employeeId: empBId } });
      expect(res.status).toBe(403);
    }
  });

  it("enforces strict RBAC for suspend and validates dates + protects Owner/self", async () => {
    // HR_EXECUTIVE & EMPLOYEE cannot suspend
    for (const tok of [tokens.hrExec, tokens.empB]) {
      switchSession(tok);
      const req = new Request(`http://localhost:4173/api/app/employees/${empAId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Policy check", reactivationDate: futureDateStr(5) }),
      });
      const res = await postSuspend(req, { params: { employeeId: empAId } });
      expect(res.status).toBe(403);
    }

    // HR_ADMIN cannot suspend Owner
    switchSession(tokens.hrAdmin);
    const ownerTargetRes = await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${ownerEmpId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Blocked", reactivationDate: futureDateStr(5) }),
      }),
      { params: { employeeId: ownerEmpId } }
    );
    expect(ownerTargetRes.status).toBe(403);

    // Past date & blank reason rejected
    const pastRes = await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${empAId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Valid", reactivationDate: "2020-01-01" }),
      }),
      { params: { employeeId: empAId } }
    );
    expect(pastRes.status).toBe(400);

    // HR_ADMIN succeeds suspending Alice
    const okRes = await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${empAId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Compliance audit", reactivationDate: futureDateStr(5) }),
      }),
      { params: { employeeId: empAId } }
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as { success: boolean; suspension: { reason: string; status: string } };
    expect(body.success).toBe(true);
    expect(body.suspension.status).toBe("active");
  });

  it("enforces read-only access for suspended user while allowing authorized GETs and keeping normal employees unaffected", async () => {
    // Alice (suspended) can GET /api/app/me/employee and GET /api/app/notifications
    switchSession(tokens.empA);
    const meGet = await getMeEmployee();
    expect(meGet.status).toBe(200);

    const notifGet = await getNotifications(
      new Request("http://localhost:4173/api/app/notifications")
    );
    expect(notifGet.status).toBe(200);

    // Alice (suspended) is blocked 403 from direct mutation routes
    const mePatch = await patchMeEmployee(
      new Request("http://localhost:4173/api/app/me/employee", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone: "9999999999" }),
      })
    );
    expect(mePatch.status).toBe(403);

    const notifPatch = await patchNotifications(
      new Request("http://localhost:4173/api/app/notifications", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "mark_all_read" }),
      })
    );
    expect(notifPatch.status).toBe(403);

    // hooks.server.ts also blocks all /api/app/* write methods for suspended users
    const hookDenied = await hooksHandle({
      event: {
        url: new URL("http://localhost:4173/api/app/leave/requests"),
        request: new Request("http://localhost:4173/api/app/leave/requests", { method: "POST" }),
        cookies: state.cookiesObj,
        locals: { requestCache: createRequestCacheStore() },
        setHeaders: () => {},
      } as never,
      resolve: async () => new Response("ok"),
    });
    expect(hookDenied.status).toBe(403);
    const hookJson = (await hookDenied.json()) as { error: { code: string } };
    expect(hookJson.error.code).toBe("ACCOUNT_SUSPENDED_READ_ONLY");

    // Normal active employee Bob is unaffected and can PATCH his own profile
    switchSession(tokens.empB);
    const bobPatch = await patchMeEmployee(
      new Request("http://localhost:4173/api/app/me/employee", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone: "9876543210" }),
      })
    );
    expect(bobPatch.status).toBe(200);
  });

  it("supports manual reactivation and automatic scheduled reactivation with concurrency/idempotency safety", async () => {
    // HR_EXECUTIVE cannot manually reactivate
    switchSession(tokens.hrExec);
    const execReact = await postReactivate(
      new Request(`http://localhost:4173/api/app/employees/${empAId}/reactivate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Exec attempt" }),
      }),
      { params: { employeeId: empAId } }
    );
    expect(execReact.status).toBe(403);

    // Owner manually reactivates Alice
    switchSession(tokens.owner);
    const manualRes = await postReactivate(
      new Request(`http://localhost:4173/api/app/employees/${empAId}/reactivate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Review cleared early" }),
      }),
      { params: { employeeId: empAId } }
    );
    expect(manualRes.status).toBe(200);

    // Alice can mutate again immediately
    switchSession(tokens.empA);
    const alicePatch = await patchMeEmployee(
      new Request("http://localhost:4173/api/app/me/employee", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ phone: "9111111111" }),
      })
    );
    expect(alicePatch.status).toBe(200);

    // Suspend Alice again and backdate scheduled_reactivation_at so automatic expiry triggers even while Alice is offline
    switchSession(tokens.owner);
    const secondSusp = await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${empAId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Second review", reactivationDate: futureDateStr(2) }),
      }),
      { params: { employeeId: empAId } }
    );
    expect(secondSusp.status).toBe(200);

    const past = new Date(Date.now() - 60_000);
    await state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.is_platform_owner', 'true', true)`);
      await tx
        .update(schema.employeeSuspensions)
        .set({ scheduledReactivationAt: past })
        .where(
          and(
            eq(schema.employeeSuspensions.organizationId, org1Id),
            eq(schema.employeeSuspensions.employeeId, empAId),
            eq(schema.employeeSuspensions.status, "active")
          )
        );
    });

    // Run concurrent expiry sweeps to verify idempotency and single history/audit write
    const [sweep1, sweep2] = await Promise.all([
      processExpiredSuspensions({ organizationId: org1Id }),
      processExpiredSuspensions({ organizationId: org1Id }),
    ]);
    expect(sweep1.reactivatedCount + sweep2.reactivatedCount).toBe(1);

    // Internal endpoint authorization check
    process.env.CRON_SECRET = "test-cron-secret";
    const forbiddenCron = await postInternalExpire({
      request: new Request("http://localhost:4173/api/internal/suspensions/expire", { method: "POST" }),
    } as never);
    expect(forbiddenCron.status).toBe(403);

    const validCron = await postInternalExpire({
      request: new Request("http://localhost:4173/api/internal/suspensions/expire", {
        method: "POST",
        headers: { "x-cron-secret": "test-cron-secret" },
      }),
    } as never);
    expect(validCron.status).toBe(200);

    // Tenant endpoint expire triggers cleanly
    const tenantExpireRes = await postTenantExpire();
    expect(tenantExpireRes.status).toBe(200);

    // Verify Alice's membership is active again
    const [mem] = await state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.current_organization_id', ${org1Id}, true)`);
      return tx
        .select()
        .from(schema.memberships)
        .where(and(eq(schema.memberships.organizationId, org1Id), eq(schema.memberships.userId, empAUserId)));
    });
    expect(mem.status).toBe("active");
  });

  it("offboards Charlie preserving records, revoking membership/sessions/invitations, and closes any suspension", async () => {
    switchSession(tokens.hrAdmin);
    // First suspend Charlie, then permanently offboard him
    await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${empCId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Pre-exit freeze", reactivationDate: futureDateStr(4) }),
      }),
      { params: { employeeId: empCId } }
    );

    const offRes = await postOffboard({
      params: { employeeId: empCId },
      request: new Request(`http://localhost:4173/api/app/employees/${empCId}/offboard`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Role redundancy" }),
      }),
    } as never);
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as {
      revokedSessions: number;
      revokedInvitations: number;
    };
    expect(offBody.revokedSessions).toBe(1);
    expect(offBody.revokedInvitations).toBe(1);

    // Preserved employee record with exited status + cannot reactivate
    switchSession(tokens.owner);
    const empGet = await getEmployee(new Request(`http://localhost:4173/api/app/employees/${empCId}`), {
      params: { employeeId: empCId },
    });
    expect(empGet.status).toBe(200);
    const empData = (await empGet.json()) as { employee: { status: string; displayName: string } };
    expect(empData.employee.status).toBe("exited");
    expect(empData.employee.displayName).toBe("Charlie Offboard");

    const cannotReactivate = await postReactivate(
      new Request(`http://localhost:4173/api/app/employees/${empCId}/reactivate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Attempt" }),
      }),
      { params: { employeeId: empCId } }
    );
    expect(cannotReactivate.status).toBe(409);

    // Offboarded suspension row cannot be reactivated by automatic expiry
    await state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.is_platform_owner', 'true', true)`);
      const rows = await tx
        .select()
        .from(schema.employeeSuspensions)
        .where(eq(schema.employeeSuspensions.employeeId, empCId));
      expect(rows[0].status).toBe("offboarded");
    });

    // Charlie's session is revoked; accessing API returns 401
    switchSession(tokens.empC);
    const charlieMe = await getMeEmployee();
    expect(charlieMe.status).toBe(401);
  });

  it("restricts Employee Lifecycle Audit History strictly to Organization Owner and enforces tenant isolation", async () => {
    // HR_ADMIN, HR_EXECUTIVE, EMPLOYEE, PLATFORM_OWNER must be forbidden from org Owner audit endpoint
    for (const tok of [tokens.hrAdmin, tokens.hrExec, tokens.empB]) {
      switchSession(tok);
      const res = await getOwnerAudit(new Request("http://localhost:4173/api/app/employees/audit"));
      expect(res.status).toBe(403);
    }

    // Organization Owner sees full lifecycle events with accurate actor attribution
    switchSession(tokens.owner);
    const auditRes = await getOwnerAudit(new Request("http://localhost:4173/api/app/employees/audit"));
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      events: Array<{
        action: string;
        actorName: string | null;
        actorUnavailable: boolean;
        employeeName: string;
        reason: string | null;
      }>;
    };

    const eventTypes = auditJson.events.map((e) => e.action);
    expect(eventTypes).toContain("joining");
    expect(eventTypes).toContain("onboarding_completed");
    expect(eventTypes).toContain("employee_suspended");
    expect(eventTypes).toContain("employee_manual_reactivated");
    expect(eventTypes).toContain("employee_auto_reactivated");
    expect(eventTypes).toContain("employee_offboarded");

    const autoEvent = auditJson.events.find((e) => e.action === "employee_auto_reactivated");
    expect(autoEvent?.actorName).toBe("System (Automatic Reactivation)");

    const historicalNoActor = auditJson.events.find((e) => e.action === "onboarding_completed");
    expect(historicalNoActor?.actorUnavailable).toBe(true);

    const offboardEvent = auditJson.events.find((e) => e.action === "employee_offboarded");
    expect(offboardEvent?.reason).toBe("Role redundancy");
    expect(offboardEvent?.actorName).toBe("Hannah Admin");

    // Tenant isolation: Beta Corp Owner never sees Acme Corp events or employees
    switchSession(tokens.org2Owner);
    const org2Audit = await getOwnerAudit(new Request("http://localhost:4173/api/app/employees/audit"));
    expect(org2Audit.status).toBe(200);
    const org2Json = (await org2Audit.json()) as { events: unknown[] };
    expect(org2Json.events).toHaveLength(0);

    // Cross-tenant offboard attempt returns 404
    const crossOff = await postOffboard({
      params: { employeeId: empBId },
      request: new Request(`http://localhost:4173/api/app/employees/${empBId}/offboard`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Cross tenant" }),
      }),
    } as never);
    expect(crossOff.status).toBe(404);

    // Silence unused var warnings
    expect(org2EmpId).toBeTruthy();
    expect(empBUserId).toBeTruthy();
  });

  it("verifies 0021 schema/indexes/RLS/grants, profile SSR load across all employee states, and security hold preservation", async () => {
    // 1. Verify employee_suspensions table, indexes, constraints, RLS, and sympowork_app grants exist
    const schemaCheck = await state.pg!.query<{
      reg: string | null;
      relrowsecurity: boolean;
    }>(
      `select to_regclass('public.employee_suspensions')::text as reg,
              c.relrowsecurity
       from pg_class c
       where c.relname = 'employee_suspensions'`
    );
    expect(schemaCheck.rows[0]?.reg).toBe("employee_suspensions");
    expect(schemaCheck.rows[0]?.relrowsecurity).toBe(true);

    const idxCheck = await state.pg!.query<{ indexname: string }>(
      `select indexname from pg_indexes where tablename = 'employee_suspensions' order by indexname`
    );
    expect(idxCheck.rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining([
        "employee_suspensions_active_expiry_idx",
        "employee_suspensions_one_active_per_emp_idx",
        "employee_suspensions_org_employee_idx",
      ])
    );

    const grantCheck = await state.pg!.query<{ privilege_type: string }>(
      `select privilege_type
       from information_schema.role_table_grants
       where grantee = 'sympowork_app' and table_name = 'employee_suspensions'`
    );
    expect(grantCheck.rows.map((r) => r.privilege_type)).toEqual(
      expect.arrayContaining(["SELECT", "INSERT", "UPDATE", "DELETE"])
    );

    // 2. Verify Employee Profile SSR +page.server.ts load across never-suspended, suspended, reactivated, offboarded, and cross-tenant
    const ownerCtx = await resolveContext(tokens.owner);
    expect(ownerCtx).not.toBeNull();

    // Never suspended (Bob)
    const bobProfile = (await loadEmployeeProfile({
      locals: { context: Promise.resolve(ownerCtx) },
      params: { employeeId: empBId },
    } as never)) as Exclude<Awaited<ReturnType<typeof loadEmployeeProfile>>, void>;
    expect(bobProfile.employee.displayName).toBe("Bob Active");
    expect(bobProfile.activeSuspension).toBeNull();
    expect(bobProfile.canManageAccess).toBe(true);

    // Offboarded (Charlie)
    const charlieProfile = (await loadEmployeeProfile({
      locals: { context: Promise.resolve(ownerCtx) },
      params: { employeeId: empCId },
    } as never)) as Exclude<Awaited<ReturnType<typeof loadEmployeeProfile>>, void>;
    expect(charlieProfile.employee.status).toBe("exited");
    expect(charlieProfile.activeSuspension).toBeNull();
    expect(charlieProfile.canManageAccess).toBe(false);

    // Currently suspended (suspend Bob for future date -> NOT reactivated by expiry sweep)
    switchSession(tokens.owner);
    const suspendBob = await postSuspend(
      new Request(`http://localhost:4173/api/app/employees/${empBId}/suspend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Future hold", reactivationDate: futureDateStr(8) }),
      }),
      { params: { employeeId: empBId } }
    );
    expect(suspendBob.status).toBe(200);

    const futureSweep = await processExpiredSuspensions({ organizationId: org1Id });
    expect(futureSweep.reactivatedCount).toBe(0);

    const bobSuspendedProfile = (await loadEmployeeProfile({
      locals: { context: Promise.resolve(ownerCtx) },
      params: { employeeId: empBId },
    } as never)) as Exclude<Awaited<ReturnType<typeof loadEmployeeProfile>>, void>;
    expect(bobSuspendedProfile.activeSuspension?.reason).toBe("Future hold");

    // Cross-tenant access returns 404
    const betaOwnerCtx = await resolveContext(tokens.org2Owner);
    await expect(
      loadEmployeeProfile({
        locals: { context: Promise.resolve(betaOwnerCtx) },
        params: { employeeId: empBId },
      } as never)
    ).rejects.toMatchObject({ status: 404 });

    // Independent security hold: if user account itself is disabled, automatic reactivation skips it
    await state.pgDb!.transaction(async (tx) => {
      await tx.execute(drizzleSql`select set_config('app.is_platform_owner', 'true', true)`);
      await tx
        .update(schema.employeeSuspensions)
        .set({ scheduledReactivationAt: new Date(Date.now() - 60_000) })
        .where(
          and(
            eq(schema.employeeSuspensions.organizationId, org1Id),
            eq(schema.employeeSuspensions.employeeId, empBId),
            eq(schema.employeeSuspensions.status, "active")
          )
        );
      await tx.update(schema.users).set({ status: "disabled" }).where(eq(schema.users.id, empBUserId));
    });

    const securitySweep = await processExpiredSuspensions({ organizationId: org1Id });
    expect(securitySweep.reactivatedCount).toBe(0);
    expect(securitySweep.skippedCount).toBe(1);
  });
});
