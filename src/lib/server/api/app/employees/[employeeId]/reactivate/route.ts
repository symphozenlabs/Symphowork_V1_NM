import { AppError, errorResponse } from "@/lib/errors";
import { manualReactivateEmployee } from "@/modules/employees/suspension";

export async function POST(request: Request, context: { params: { employeeId: string } }) {
  try {
    let body: { reason?: string } = {};
    try {
      const text = await request.text();
      if (text.trim()) {
        body = JSON.parse(text) as { reason?: string };
      }
    } catch {
      throw new AppError("VALIDATION_ERROR", "Invalid request body.", 400);
    }

    const result = await manualReactivateEmployee(context.params.employeeId, {
      reason: body.reason,
    });
    return Response.json({ success: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}
