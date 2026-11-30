import type { RequestHandler } from './$types';
import { AppError, errorResponse } from '$lib/errors';
import { offboardEmployee } from '@/modules/employees/offboarding';

export const POST: RequestHandler = async ({ params, request }) => {
  try {
    let body: { reason?: string } = {};
    try {
      const text = await request.text();
      if (text.trim()) {
        body = JSON.parse(text) as { reason?: string };
      }
    } catch {
      throw new AppError('VALIDATION_ERROR', 'Invalid request body.', 400);
    }
    return Response.json({
      success: true,
      ...(await offboardEmployee(params.employeeId, { reason: body.reason ?? '' })),
    });
  } catch (error) {
    return errorResponse(error);
  }
};
