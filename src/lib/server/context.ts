import { createHash } from 'node:crypto';
import { and, desc, eq, gt, inArray, sql } from 'drizzle-orm';
import { error, isHttpError } from '@sveltejs/kit';
import { database } from './database';
import * as schema from './schema';
import { ALL_PERMISSION_KEYS, ROLE_PERMISSIONS } from '$lib/domain/rbac/permissions';
import type { Context, SuspensionContext } from '$lib/auth/policy';
import { logger } from '$lib/logger';
import { logPerf } from '$lib/server/perf-logger';

// Authorization is resolved from the database for every request; never cache it across requests.
export async function resolveContext(token: string | undefined): Promise<Context | null> {
  if (!token) return null;
  const tokenHash = createHash('sha256').update(token).digest('hex');

  try {
    const db = database();
    const sessionStart = performance.now();
    const [row] = await db.select({
      id: schema.users.id,
      email: schema.users.email,
      fullName: schema.users.fullName,
      platformRole: schema.users.platformRole,
      mustChangePassword: schema.users.mustChangePassword,
      expiresAt: schema.sessions.expiresAt
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.sessions.userId, schema.users.id))
    .where(and(
      eq(schema.sessions.tokenHash, tokenHash),
      gt(schema.sessions.expiresAt, new Date()),
      eq(schema.users.status, 'active')
    )).limit(1);

    const sessionDuration = performance.now() - sessionStart;
    logPerf('DB', 'session-lookup', sessionDuration, row ? 'HIT' : 'MISS', 150);

    if (!row) return null;

    const base: Context = {
      user: {
        id: row.id,
        email: row.email,
        fullName: row.fullName,
        platformRole: row.platformRole,
        mustChangePassword: row.mustChangePassword
      },
      organization: null,
      membership: null,
      role: null,
      permissions: [],
      isDepartmentManager: false,
      suspension: null
    };

    if (row.platformRole !== 'NONE') {
      return base;
    }

    // Consolidated single transaction with parallelized organizational queries
    const orgStart = performance.now();
    const { resolved, needsExpiryReconcile } = await db.transaction(async tx => {
      await tx.execute(sql`select set_config('app.current_user_id', ${row.id}, true), set_config('app.is_platform_owner', 'true', true)`);
      const membershipRows = await tx.select()
        .from(schema.memberships)
        .where(and(
          eq(schema.memberships.userId, row.id),
          inArray(schema.memberships.status, ['active', 'suspended'])
        ))
        .limit(20);

      const prioritizedMemberships = [...membershipRows].sort((a, b) => {
        if (a.status === b.status) return 0;
        return a.status === 'active' ? -1 : 1;
      });
      const membership = prioritizedMemberships[0];

      if (!membership) error(403, 'You do not have access to an organization.');

      await tx.execute(sql`select set_config('app.is_platform_owner', 'false', true), set_config('app.current_organization_id', ${membership.organizationId}, true)`);

      // Parallelize remaining relational lookups concurrently within the active transaction
      const [[organization], [role], assigned, [manager], [activeSuspension]] = await Promise.all([
        tx.select({
          id: schema.organizations.id,
          name: schema.organizations.name,
          timezone: schema.organizations.timezone
        })
        .from(schema.organizations)
        .where(and(eq(schema.organizations.id, membership.organizationId), eq(schema.organizations.status, 'active')))
        .limit(1),

        tx.select({ id: schema.roles.id, key: schema.roles.key })
          .from(schema.roles)
          .where(eq(schema.roles.id, membership.roleId))
          .limit(1),

        tx.select({ key: schema.permissions.key })
          .from(schema.rolePermissions)
          .innerJoin(schema.permissions, eq(schema.rolePermissions.permissionId, schema.permissions.id))
          .where(eq(schema.rolePermissions.roleId, membership.roleId)),

        tx.select({ id: schema.departments.id })
          .from(schema.departments)
          .innerJoin(schema.employees, eq(schema.employees.id, schema.departments.headEmployeeId))
          .where(and(
            eq(schema.departments.organizationId, membership.organizationId),
            eq(schema.departments.status, 'active'),
            eq(schema.employees.organizationId, membership.organizationId),
            eq(schema.employees.userId, row.id),
            inArray(schema.employees.status, ['active', 'probation', 'confirmed', 'notice_period'])
          )).limit(1),

        membership.status === 'suspended'
          ? tx.select()
              .from(schema.employeeSuspensions)
              .where(and(
                eq(schema.employeeSuspensions.organizationId, membership.organizationId),
                eq(schema.employeeSuspensions.userId, row.id),
                eq(schema.employeeSuspensions.status, 'active')
              ))
              .orderBy(desc(schema.employeeSuspensions.createdAt))
              .limit(1)
          : Promise.resolve([undefined])
      ]);

      if (!organization) error(403, 'Organization workspace is not available.');
      if (!role) error(403, 'Organization role is not available.');

      const now = new Date();
      const isExpired = Boolean(activeSuspension && activeSuspension.scheduledReactivationAt <= now);

      const suspension: SuspensionContext | null = activeSuspension && !isExpired
        ? {
            id: activeSuspension.id,
            reason: activeSuspension.reason,
            suspendedAt: activeSuspension.suspendedAt.toISOString(),
            scheduledReactivationDate: activeSuspension.scheduledReactivationDate,
            scheduledReactivationAt: activeSuspension.scheduledReactivationAt.toISOString(),
          }
        : null;

      const compatibilityRoleKey = role.key === 'ORG_ADMIN' ? 'ORGANIZATION_OWNER' : role.key === 'FINANCE_MANAGER' ? 'FINANCE_ADMIN' : role.key;
      const contextObj: Context = {
        ...base,
        organization,
        membership: { organizationId: membership.organizationId, status: membership.status },
        role,
        permissions: compatibilityRoleKey === 'ORGANIZATION_OWNER'
          ? [...ALL_PERMISSION_KEYS]
          : assigned.length ? assigned.map(x => x.key) : [...(ROLE_PERMISSIONS[compatibilityRoleKey] ?? [])],
        navigationPermissions: compatibilityRoleKey === 'ORGANIZATION_OWNER'
          ? [...ALL_PERMISSION_KEYS]
          : [...(ROLE_PERMISSIONS[compatibilityRoleKey] ?? [])],
        isDepartmentManager: Boolean(manager),
        suspension
      };

      return { resolved: contextObj, needsExpiryReconcile: isExpired };
    });

    if (needsExpiryReconcile && resolved.organization && resolved.membership?.status === 'suspended') {
      try {
        const { processExpiredSuspensions } = await import('@/modules/employees/suspension');
        const outcome = await processExpiredSuspensions({
          organizationId: resolved.organization.id,
          userId: row.id
        });
        if (outcome.reactivatedCount > 0) {
          resolved.membership = { ...resolved.membership, status: 'active' };
          resolved.suspension = null;
        }
      } catch {
        // Keep suspended state fail-closed if expiry reconcile fails
      }
    }

    const orgDuration = performance.now() - orgStart;
    logPerf('DB', 'org-context', orgDuration, 'RESOLVED', 250);

    return resolved;
  } catch (cause) {
    if (isHttpError(cause)) throw cause;
    // Database exceptions can include SQL parameters such as session hashes.
    // Keep the failure sanitized in logs and responses.
    const err = cause as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
    const errorCode =
      typeof err?.code === 'string'
        ? err.code
        : typeof err?.cause?.code === 'string'
          ? err.cause.code
          : null;
    console.error('ResolveContext failed; details withheld.');
    if (errorCode) {
      logger.error('resolve_context_db_error', {
        errorName: typeof err?.name === 'string' ? err.name : 'Error',
        errorCode
      });
    }
    error(503, 'The session service is unavailable.');
  }
}
