import { errorResponse, AppError } from "@/lib/errors";

/** The run-level payment endpoint is intentionally retired: payment is employee-scoped. */
export async function POST() {
  return errorResponse(new AppError("VALIDATION_ERROR", "Run-level payment is disabled. Mark each employee Paid individually.", 410));
}
