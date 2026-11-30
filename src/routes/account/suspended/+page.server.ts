import { redirect } from '@sveltejs/kit';

export const load: import('./$types').PageServerLoad = async ({ locals }) => {
  const context = await locals.context;
  if (!context) {
    redirect(303, '/login');
  }
  if (context.user.platformRole !== 'NONE') {
    redirect(303, '/platform');
  }
  if (!context.organization) {
    redirect(303, '/platform');
  }
  if (context.membership?.status !== 'suspended') {
    redirect(303, '/app');
  }

  return {
    user: context.user,
    organizationName: context.organization.name,
    timezone: context.organization.timezone,
    suspension: context.suspension ?? null,
  };
};
