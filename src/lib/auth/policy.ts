import { ROLE_PERMISSIONS, isReadOnlyPermission } from '$lib/domain/rbac/permissions';
export type User = { id: string; email: string; fullName: string; platformRole: string; mustChangePassword: boolean };
export type SuspensionContext = {
 id: string;
 reason: string;
 suspendedAt: string;
 scheduledReactivationDate: string;
 scheduledReactivationAt: string;
};
export type Context = {
 user: User; organization: { id: string; name: string; timezone: string } | null;
 membership: { organizationId: string; status: string } | null;
 role: { id: string; key: string } | null; permissions: string[]; navigationPermissions?: string[]; isDepartmentManager: boolean;
 suspension?: SuspensionContext | null;
};
export function isSuspendedContext(context: Context | null | undefined): boolean {
 return Boolean(context?.organization && context?.membership?.status === 'suspended');
}
export function can(context: Context | null, permission: string, organizationId?: string): boolean {
 if (!context) return false;
 if (context.user.platformRole === 'PLATFORM_OWNER') return true;
 if (!context.organization || !context.membership ||
     !['active', 'suspended'].includes(context.membership.status) ||
     context.organization.id !== context.membership.organizationId ||
     organizationId && organizationId !== context.organization.id) return false;
 if (context.membership.status === 'suspended' && !isReadOnlyPermission(permission)) return false;
 const roleKey = context.role?.key === 'ORG_ADMIN' ? 'ORGANIZATION_OWNER' : context.role?.key === 'FINANCE_MANAGER' ? 'FINANCE_ADMIN' : context.role?.key;
 return roleKey === 'ORGANIZATION_OWNER' || context.permissions.includes(permission) ||
   Boolean(roleKey && ROLE_PERMISSIONS[roleKey]?.some(p => p === permission));
}
