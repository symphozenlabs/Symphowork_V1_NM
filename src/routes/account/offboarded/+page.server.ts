import { error, redirect } from '@sveltejs/kit';
import { resolveAccountStatusForSession } from '$lib/server/account-status';
import { SESSION_COOKIE } from '$lib/server/proxy-policy';

export const load: import('./$types').PageServerLoad = async ({ locals, cookies }) => {
  const status = locals.accountStatus ?? (await resolveAccountStatusForSession(cookies.get(SESSION_COOKIE)));
  if (!status) {
    redirect(303, '/login');
  }
  if (status.kind === 'platform') {
    redirect(303, '/platform');
  }
  if (status.kind === 'active' || status.kind === 'suspended') {
    redirect(303, '/app');
  }
  if (status.kind !== 'offboarded') {
    error(403, 'You do not have access to an organization.');
  }

  return {
    user: status.user,
    organizationName: status.organization.name,
  };
};
