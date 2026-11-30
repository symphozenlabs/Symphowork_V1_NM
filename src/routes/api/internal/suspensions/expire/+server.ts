import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from './$types';
import { AppError, errorResponse } from '$lib/errors';
import { getSessionUser } from '@/modules/identity/auth';
import { processExpiredSuspensions } from '@/modules/employees/suspension';

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export const POST: RequestHandler = async ({ request }) => {
  try {
    const configuredSecret = process.env.CRON_SECRET?.trim();
    const authHeader = request.headers.get('authorization');
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const headerSecret = request.headers.get('x-cron-secret')?.trim() || bearer;

    let authorized = false;
    if (configuredSecret && headerSecret && constantTimeEquals(headerSecret, configuredSecret)) {
      authorized = true;
    } else {
      const sessionUser = await getSessionUser().catch(() => null);
      if (sessionUser?.platformRole === 'PLATFORM_OWNER') {
        authorized = true;
      } else if (!configuredSecret && !sessionUser) {
        throw new AppError('SERVICE_UNAVAILABLE', 'Cron secret is not configured.', 503);
      }
    }

    if (!authorized) {
      throw new AppError('FORBIDDEN', 'You are not authorized to run suspension expiry.', 403);
    }

    const result = await processExpiredSuspensions();
    return Response.json({ success: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
};
