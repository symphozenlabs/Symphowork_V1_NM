import { getRequestEvent } from "$app/server";
import { memoizeRequest, getRequestCacheStore } from '@/lib/server/request-cache';
import { and, desc, eq, inArray, lte } from "drizzle-orm";
import { db, withPlatformTransaction, withTenantTransaction, withUserTransaction } from "@/db/client";
import { employeeSuspensions, memberships, organizations, roles } from "@/db/schema";
import { AppError } from "@/lib/errors";
import { requireSession } from "@/modules/identity/auth";
import { ALL_PERMISSION_KEYS, ROLE_PERMISSIONS } from "@/modules/rbac/permissions";

export type SuspensionDetails = {
  id: string;
  reason: string;
  suspendedAt: string;
  scheduledReactivationDate: string;
  scheduledReactivationAt: string;
};

export type TenantContext =
  | {
      user: Awaited<ReturnType<typeof requireSession>>;
      organization: null;
      membership: null;
      role: null;
      permissions: string[];
      suspension?: null;
    }
  | {
      user: Awaited<ReturnType<typeof requireSession>>;
      organization: typeof organizations.$inferSelect;
      membership: typeof memberships.$inferSelect;
      role: typeof roles.$inferSelect;
      permissions: string[];
      suspension?: SuspensionDetails | null;
    };

export function assertActiveMembership(context: TenantContext | { membership?: { status: string } | null }): void {
  if (!context.membership || context.membership.status === "suspended") {
    throw new AppError(
      "FORBIDDEN",
      "Your organization access is currently suspended (read-only). Changes cannot be made until reactivation.",
      403
    );
  }
  if (context.membership.status !== "active") {
    throw new AppError("FORBIDDEN", "An active organization membership is required.", 403);
  }
}

// Request-scoped WeakMap cache keyed on the immutable RequestEvent cookies object
const requestContextCache = new WeakMap<object, TenantContext>();

export async function getCachedTenantContext(organizationId?: string): Promise<TenantContext | null> {
  const store = getRequestCacheStore?.();
  if (store) {
    const svelteContext = store.sharedData.get("svelteContext");
    if (svelteContext) {
      if (svelteContext.user.platformRole === "PLATFORM_OWNER") {
        return {
          user: svelteContext.user,
          organization: null,
          membership: null,
          role: null,
          permissions: [],
        };
      }
      if (!organizationId || (svelteContext.organization && svelteContext.organization.id === organizationId)) {
        if (svelteContext.organization && svelteContext.membership && svelteContext.role) {
          return {
            user: svelteContext.user,
            organization: svelteContext.organization,
            membership: { ...svelteContext.membership, roleId: svelteContext.role.id },
            role: svelteContext.role,
            permissions: svelteContext.permissions ?? [],
            suspension: svelteContext.suspension ?? null,
          } as TenantContext;
        }
      }
    }
    const cached = store.sharedData.get("tenantContext");
    if (cached) {
      if (cached.user.platformRole === "PLATFORM_OWNER") return cached;
      if (!organizationId || (cached.organization && cached.organization.id === organizationId)) {
        return cached;
      }
    }
  }

  try {
    const cookieStore = getRequestEvent().cookies;
    if (!cookieStore || typeof cookieStore !== "object") return null;
    const cached = requestContextCache.get(cookieStore);
    if (!cached) return null;
    if (cached.user.platformRole === "PLATFORM_OWNER") {
      return cached;
    }
    if (organizationId && (!cached.organization || cached.organization.id !== organizationId)) {
      return null;
    }
    return cached;
  } catch {
    return null;
  }
}

export function setCachedTenantContext(cookieStore: object, context: TenantContext): void {
  const store = getRequestCacheStore?.();
  if (store) {
    store.sharedData.set("tenantContext", context);
  }
  requestContextCache.set(cookieStore, context);
}

export function clearCachedTenantContext(cookieStore: object): void {
  const store = getRequestCacheStore?.();
  if (store) {
    store.sharedData.delete("tenantContext");
  }
  requestContextCache.delete(cookieStore);
}

async function reconcileSuspendedMembershipIfExpired(
  organizationId: string,
  userId: string
): Promise<{ reactivated: boolean; suspension: SuspensionDetails | null }> {
  try {
    if (typeof withTenantTransaction !== "function") {
      return { reactivated: false, suspension: null };
    }
    const { processExpiredSuspensions } = await import("@/modules/employees/suspension");
    const now = new Date();
    const expiredCheck = await withTenantTransaction(organizationId, async (tx) => {
      const [activeRow] = await tx
        .select()
        .from(employeeSuspensions)
        .where(
          and(
            eq(employeeSuspensions.organizationId, organizationId),
            eq(employeeSuspensions.userId, userId),
            eq(employeeSuspensions.status, "active")
          )
        )
        .orderBy(desc(employeeSuspensions.createdAt))
        .limit(1);
      return activeRow ?? null;
    });

    if (expiredCheck && expiredCheck.scheduledReactivationAt <= now) {
      const res = await processExpiredSuspensions({ organizationId, userId, now });
      if (res.reactivatedCount > 0) {
        return { reactivated: true, suspension: null };
      }
    }

    if (!expiredCheck) {
      return { reactivated: false, suspension: null };
    }

    return {
      reactivated: false,
      suspension: {
        id: expiredCheck.id,
        reason: expiredCheck.reason,
        suspendedAt: expiredCheck.suspendedAt.toISOString(),
        scheduledReactivationDate: expiredCheck.scheduledReactivationDate,
        scheduledReactivationAt: expiredCheck.scheduledReactivationAt.toISOString(),
      },
    };
  } catch {
    return { reactivated: false, suspension: null };
  }
}

export const resolveTenantContext = memoizeRequest(async (organizationId?: string) => {
  // Check request-scoped cache first if available for the requested organization
  const cached = await getCachedTenantContext(organizationId);
  if (cached) {
    return cached;
  }

  const user = await requireSession();
  if (user.platformRole === "PLATFORM_OWNER") {
    const platformResult: TenantContext = {
      user,
      organization: null,
      membership: null,
      role: null,
      permissions: [] as string[],
      suspension: null,
    };
    try {
      const cookieStore = getRequestEvent().cookies;
      if (cookieStore && typeof cookieStore === "object") {
        setCachedTenantContext(cookieStore, platformResult);
      }
    } catch {
      // Ignore in non-HTTP or test contexts
    }
    return platformResult;
  }

  let membership: typeof memberships.$inferSelect | undefined;
  let organization: typeof organizations.$inferSelect | undefined;
  let role: typeof roles.$inferSelect | undefined;

  try {
    const rows = await db
      .select({
        membership: memberships,
        organization: organizations,
        role: roles,
      })
      .from(memberships)
      .innerJoin(organizations, and(eq(organizations.id, memberships.organizationId), eq(organizations.status, "active")))
      .innerJoin(roles, eq(roles.id, memberships.roleId))
      .where(
        organizationId
          ? and(
              eq(memberships.userId, user.id),
              eq(memberships.organizationId, organizationId),
              inArray(memberships.status, ["active", "suspended"])
            )
          : and(eq(memberships.userId, user.id), inArray(memberships.status, ["active", "suspended"]))
      )
      .limit(20);

    const prioritized = [...rows].sort((a, b) => {
      if (a.membership.status === b.membership.status) return 0;
      return a.membership.status === "active" ? -1 : 1;
    });

    if (prioritized[0]) {
      membership = prioritized[0].membership;
      organization = prioritized[0].organization;
      role = prioritized[0].role;
    }
  } catch {
    // Fall back to query api if select is mocked differently in tests
  }

  if (!membership || !organization || !role) {
    const findMembership = async (targetDb: { query: { memberships: { findFirst: typeof db.query.memberships.findFirst } } }) =>
      targetDb.query.memberships.findFirst({
        where: organizationId
          ? and(
              eq(memberships.userId, user.id),
              eq(memberships.organizationId, organizationId),
              inArray(memberships.status, ["active", "suspended"])
            )
          : and(eq(memberships.userId, user.id), inArray(memberships.status, ["active", "suspended"])),
      });

    membership = typeof withUserTransaction === "function"
      ? await withUserTransaction(user.id, (tx) => findMembership(tx))
      : await findMembership(db);

    if (!membership && typeof withPlatformTransaction === "function") {
      membership = await withPlatformTransaction((tx) => findMembership(tx));
    }

    if (!membership || (organizationId && membership.organizationId !== organizationId)) {
      throw new AppError("ORG_ACCESS_DENIED", "You do not have access to this organization.", 403);
    }

    const orgFound = await db.query.organizations.findFirst({ where: eq(organizations.id, membership.organizationId) });
    if (!orgFound || orgFound.status !== "active") {
      throw new AppError("ORG_NOT_FOUND", "Organization workspace is not available.", 404);
    }
    organization = orgFound;

    const roleFound = await withTenantTransaction(membership.organizationId, (tx) =>
      tx.query.roles.findFirst({ where: eq(roles.id, membership!.roleId) })
    );
    if (!roleFound) {
      throw new AppError("ORG_NOT_FOUND", "Organization workspace is not available.", 404);
    }
    role = roleFound;
  }

  let suspension: SuspensionDetails | null = null;
  if (membership.status === "suspended") {
    const reconciled = await reconcileSuspendedMembershipIfExpired(membership.organizationId, user.id);
    if (reconciled.reactivated) {
      membership = { ...membership, status: "active" };
    } else {
      suspension = reconciled.suspension;
    }
  }

  const compatibilityRoleKey = role.key === "ORG_ADMIN" ? "ORGANIZATION_OWNER" : role.key === "FINANCE_MANAGER" ? "FINANCE_ADMIN" : role.key;
  const permissions = (
    compatibilityRoleKey === "ORGANIZATION_OWNER"
      ? Array.from(ALL_PERMISSION_KEYS)
      : compatibilityRoleKey && ROLE_PERMISSIONS[compatibilityRoleKey]
        ? Array.from(ROLE_PERMISSIONS[compatibilityRoleKey])
        : []
  ) as string[];

  const result: TenantContext = { user, organization, membership, role, permissions, suspension };

  // Store in request-scoped cache for subsequent authorize() calls in the same request
  try {
    const cookieStore = getRequestEvent().cookies;
    if (cookieStore && typeof cookieStore === "object") {
      setCachedTenantContext(cookieStore, result);
    }
  } catch {
    // Ignore in non-HTTP or test contexts
  }

  const store = getRequestCacheStore?.();
  if (store) {
    store.sharedData.set("tenantContext", result);
  }

  return result;
});
