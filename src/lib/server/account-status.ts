import { createHash } from 'node:crypto';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { database } from './database';
import * as schema from './schema';
import type { SuspensionContext, User } from '$lib/auth/policy';

export type AccountAccessStatus =
  | { kind: 'platform'; user: User }
  | {
      kind: 'active';
      user: User;
      organization: { id: string; name: string; timezone: string };
    }
  | {
      kind: 'suspended';
      user: User;
      organization: { id: string; name: string; timezone: string };
      suspension: SuspensionContext | null;
    }
  | {
      kind: 'offboarded';
      user: User;
      organization: { id: string; name: string };
      offboardedAt: string | null;
    }
  | { kind: 'no_organization'; user: User };

export async function resolveAccountStatusForSession(
  token: string | undefined
): Promise<AccountAccessStatus | null> {
  if (!token) return null;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const db = database();

  const [sessionUser] = await db
    .select({
      id: schema.users.id,
      email: schema.users.email,
      fullName: schema.users.fullName,
      platformRole: schema.users.platformRole,
      mustChangePassword: schema.users.mustChangePassword,
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.sessions.userId, schema.users.id))
    .where(
      and(
        eq(schema.sessions.tokenHash, tokenHash),
        gt(schema.sessions.expiresAt, new Date()),
        eq(schema.users.status, 'active')
      )
    )
    .limit(1);

  if (!sessionUser) return null;

  const user: User = {
    id: sessionUser.id,
    email: sessionUser.email,
    fullName: sessionUser.fullName,
    platformRole: sessionUser.platformRole,
    mustChangePassword: sessionUser.mustChangePassword,
  };

  if (user.platformRole !== 'NONE') {
    return { kind: 'platform', user };
  }

  const membershipSummary = await db.transaction(async (tx) => {
    await tx.execute(
      sql`select set_config('app.current_user_id', ${user.id}, true), set_config('app.is_platform_owner', 'true', true)`
    );

    const rows = await tx
      .select({
        membershipStatus: schema.memberships.status,
        membershipUpdatedAt: schema.memberships.updatedAt,
        organizationId: schema.organizations.id,
        organizationName: schema.organizations.name,
        organizationStatus: schema.organizations.status,
        organizationTimezone: schema.organizations.timezone,
      })
      .from(schema.memberships)
      .innerJoin(
        schema.organizations,
        eq(schema.organizations.id, schema.memberships.organizationId)
      )
      .where(eq(schema.memberships.userId, user.id));

    const activeRow = rows.find(
      (r) => r.membershipStatus === 'active' && r.organizationStatus === 'active'
    );
    if (activeRow) {
      return {
        kind: 'active' as const,
        organization: {
          id: activeRow.organizationId,
          name: activeRow.organizationName,
          timezone: activeRow.organizationTimezone,
        },
      };
    }

    const suspendedRow = rows.find(
      (r) => r.membershipStatus === 'suspended' && r.organizationStatus === 'active'
    );
    if (suspendedRow) {
      await tx.execute(
        sql`select set_config('app.is_platform_owner', 'false', true), set_config('app.current_organization_id', ${suspendedRow.organizationId}, true)`
      );
      const [activeSuspension] = await tx
        .select()
        .from(schema.employeeSuspensions)
        .where(
          and(
            eq(schema.employeeSuspensions.organizationId, suspendedRow.organizationId),
            eq(schema.employeeSuspensions.userId, user.id),
            eq(schema.employeeSuspensions.status, 'active')
          )
        )
        .orderBy(desc(schema.employeeSuspensions.createdAt))
        .limit(1);

      return {
        kind: 'suspended' as const,
        organization: {
          id: suspendedRow.organizationId,
          name: suspendedRow.organizationName,
          timezone: suspendedRow.organizationTimezone,
        },
        activeSuspension: activeSuspension ?? null,
      };
    }

    const removedRows = rows
      .filter((r) => r.membershipStatus === 'removed')
      .sort((a, b) => b.membershipUpdatedAt.getTime() - a.membershipUpdatedAt.getTime());

    if (removedRows.length > 0) {
      const latest = removedRows[0];
      return {
        kind: 'offboarded' as const,
        organization: {
          id: latest.organizationId,
          name: latest.organizationName,
        },
        offboardedAt: latest.membershipUpdatedAt.toISOString(),
      };
    }

    return { kind: 'no_organization' as const };
  });

  if (membershipSummary.kind === 'active') {
    return {
      kind: 'active',
      user,
      organization: membershipSummary.organization,
    };
  }

  if (membershipSummary.kind === 'suspended') {
    const activeSuspension = membershipSummary.activeSuspension;
    const now = new Date();
    if (activeSuspension && activeSuspension.scheduledReactivationAt <= now) {
      try {
        const { processExpiredSuspensions } = await import('@/modules/employees/suspension');
        const outcome = await processExpiredSuspensions({
          organizationId: membershipSummary.organization.id,
          userId: user.id,
          now,
        });
        if (outcome.reactivatedCount > 0) {
          return {
            kind: 'active',
            user,
            organization: membershipSummary.organization,
          };
        }
      } catch {
        // Fail closed to suspended state
      }
    }

    return {
      kind: 'suspended',
      user,
      organization: membershipSummary.organization,
      suspension: activeSuspension
        ? {
            id: activeSuspension.id,
            reason: activeSuspension.reason,
            suspendedAt: activeSuspension.suspendedAt.toISOString(),
            scheduledReactivationDate: activeSuspension.scheduledReactivationDate,
            scheduledReactivationAt: activeSuspension.scheduledReactivationAt.toISOString(),
          }
        : null,
    };
  }

  if (membershipSummary.kind === 'offboarded') {
    return {
      kind: 'offboarded',
      user,
      organization: membershipSummary.organization,
      offboardedAt: membershipSummary.offboardedAt,
    };
  }

  return { kind: 'no_organization', user };
}
