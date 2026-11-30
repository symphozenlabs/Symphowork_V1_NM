import type { Handle } from '@sveltejs/kit';
import { isHttpError, redirect } from '@sveltejs/kit';
import { errorResponse } from '@/lib/errors';
import { resolveContext } from '$lib/server/context';
import { resolveAccountStatusForSession } from '$lib/server/account-status';
import { SESSION_COOKIE, sameOriginMutation } from '$lib/server/proxy-policy';
import { perfStorage, logPerf } from '$lib/server/perf-logger';
import { createRequestCacheStore } from '@/lib/server/request-cache';
import { ensureSuspensionExpiryScheduler } from '$lib/server/suspension-scheduler';

ensureSuspensionExpiryScheduler();

export const handle: Handle = async ({ event, resolve }) => {
  const reqStart = performance.now();
  const reqId = crypto.randomUUID().slice(0, 8);
  const path = event.url.pathname;
  const method = event.request.method;

  event.locals.requestCache = createRequestCacheStore();
  return perfStorage.run({ reqId, url: path, method, startTime: reqStart }, async () => {
      if (!sameOriginMutation(event.request, event.url.origin)) {
        return Response.json({ success: false, error: { code: 'FORBIDDEN', message: 'Cross-origin mutation requests are not allowed.' } }, { status: 403 });
      }

      const security = {
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
        'x-frame-options': 'DENY',
        'permissions-policy': 'camera=(), microphone=(self), geolocation=()',
        'x-request-id': reqId
      };
      event.setHeaders(security);

      const accountStatusPage = path === '/account/offboarded' || path === '/account/suspended' || path.startsWith('/account/');
      const protectedPage = path === '/change-password' || path === '/app' || path.startsWith('/app/') ||
        accountStatusPage ||
        ((path === '/platform' || path.startsWith('/platform/')) && path !== '/platform/login');
      const protectedApi = path.startsWith('/api/app/');

      if (protectedPage || path.startsWith('/api/')) event.setHeaders({ 'cache-control': 'no-store' });

      if (protectedPage || protectedApi) {
        const authStart = performance.now();
        const sessionToken = event.cookies.get(SESSION_COOKIE);
        event.locals.context = resolveContext(sessionToken);
        let context: Awaited<ReturnType<typeof resolveContext>> = null;
        let allowOffboardedStatusPage = false;
        try {
          context = await event.locals.context;
        } catch (cause) {
          if (protectedApi) {
            if (isHttpError(cause, 403)) {
              const accountStatus = await resolveAccountStatusForSession(sessionToken).catch(() => null);
              if (accountStatus?.kind === 'offboarded') {
                const denied = Response.json(
                  {
                    success: false,
                    error: {
                      code: 'ACCOUNT_OFFBOARDED',
                      message: 'Your account has been offboarded from this organization.'
                    }
                  },
                  { status: 403 }
                );
                for (const [name, value] of Object.entries(security)) denied.headers.set(name, value);
                denied.headers.set('cache-control', 'no-store');
                if (event.url.protocol === 'https:') denied.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
                return denied;
              }
            }
            const response = errorResponse(cause);
            logPerf('AUTH', 'session-resolution', performance.now() - authStart, 'ERROR', response.status);
            for (const [name, value] of Object.entries(security)) response.headers.set(name, value);
            response.headers.set('cache-control', 'no-store');
            if (event.url.protocol === 'https:') response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
            return response;
          }

          if (isHttpError(cause, 403)) {
            const accountStatus = await resolveAccountStatusForSession(sessionToken).catch(() => null);
            if (!accountStatus) {
              redirect(303, '/login');
            }
            event.locals.accountStatus = accountStatus;
            if (accountStatus.kind === 'offboarded') {
              if (path === '/account/offboarded') {
                allowOffboardedStatusPage = true;
                event.locals.context = Promise.resolve(null);
              } else {
                redirect(303, '/account/offboarded');
              }
            } else if (accountStatus.kind === 'platform') {
              redirect(303, '/platform');
            }
          }

          if (!allowOffboardedStatusPage) {
            throw cause;
          }
        }
        const authMs = performance.now() - authStart;
        logPerf('AUTH', 'session-resolution', authMs, context ? 'VALID' : 'NONE', 200);

        if (context) {
          const store = event.locals.requestCache;
          if (store) {
            store.sharedData.set('svelteContext', context);
          }
        }

        if (
          protectedApi &&
          context?.organization &&
          context.membership?.status === 'suspended' &&
          !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
        ) {
          const denied = Response.json(
            {
              success: false,
              error: {
                code: 'ACCOUNT_SUSPENDED_READ_ONLY',
                message: 'Your organization access is currently suspended (read-only). Changes cannot be made until reactivation.'
              }
            },
            { status: 403 }
          );
          for (const [name, value] of Object.entries(security)) denied.headers.set(name, value);
          denied.headers.set('cache-control', 'no-store');
          if (event.url.protocol === 'https:') denied.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
          return denied;
        }

        if (!allowOffboardedStatusPage) {
          if (!context && protectedPage) redirect(303, path.startsWith('/platform') ? '/platform/login' : '/login');
          if (protectedPage && path.startsWith('/platform') && context?.user.platformRole === 'NONE') redirect(303, '/app');
          if (protectedPage && path.startsWith('/app') && context && !context.organization) redirect(303, '/platform');
          if (protectedPage && accountStatusPage && context) {
            if (context.user.platformRole !== 'NONE') redirect(303, '/platform');
            if (!context.organization) redirect(303, '/platform');
            if (path === '/account/offboarded') redirect(303, '/app');
            if (path === '/account/suspended' && context.membership?.status !== 'suspended') redirect(303, '/app');
            if (path !== '/account/offboarded' && path !== '/account/suspended') {
              redirect(303, context.membership?.status === 'suspended' ? '/account/suspended' : '/app');
            }
          }
        }
      }

    const response = await resolve(event);
    for (const [name, value] of Object.entries(security)) response.headers.set(name, value);
    if (event.url.protocol === 'https:') response.headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    response.headers.set('x-content-type-options', 'nosniff');
    response.headers.set('referrer-policy', 'strict-origin-when-cross-origin');
    response.headers.set('x-frame-options', 'DENY');
    if (protectedPage || path.startsWith('/api/')) response.headers.set('cache-control', 'no-store');

    const totalMs = performance.now() - reqStart;
    logPerf(method, path, totalMs, response.status, 500);

    return response;
    });
};
