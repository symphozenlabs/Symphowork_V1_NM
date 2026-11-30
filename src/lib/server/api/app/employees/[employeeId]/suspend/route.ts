import { AppError, errorResponse } from "@/lib/errors";
import { suspendEmployee } from "@/modules/employees/suspension";

export async function POST(request: Request, context: { params: { employeeId: string } }) {
  try {
    let body: { reason?: string; reactivationDate?: string } = {};
    try {
      body = (await request.json()) as { reason?: string; reactivationDate?: string };
    } catch {
      throw new AppError("VALIDATION_ERROR", "A valid JSON payload with reason and reactivationDate is required.", 400);
    }

    const result = await suspendEmployee(context.params.employeeId, {
      reason: body.reason ?? "",
      reactivationDate: body.reactivationDate ?? "",
    });
    return Response.json({ success: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}
