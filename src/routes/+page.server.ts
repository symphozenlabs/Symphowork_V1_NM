import { isHttpError, isRedirect, redirect } from '@sveltejs/kit';
import { resolveContext } from '$lib/server/context';
import { resolveAccountStatusForSession } from '$lib/server/account-status';
import { SESSION_COOKIE } from '$lib/server/proxy-policy';

export const load: import('./$types').PageServerLoad = async ({ cookies }) => {
  const token = cookies.get(SESSION_COOKIE);
  try {
    const context = await resolveContext(token);
    if (context) redirect(303, context.user.platformRole !== 'NONE' ? '/platform' : '/app');
  } catch (cause) {
    if (isRedirect(cause)) throw cause;
    if (isHttpError(cause, 403)) {
      const status = await resolveAccountStatusForSession(token).catch(() => null);
      if (status?.kind === 'offboarded') {
        redirect(303, '/account/offboarded');
      }
    }
  }
  return {};
};
