import { errorResponse } from "@/lib/errors";
import { listOwnerEmployeeLifecycleAudit } from "@/modules/employees/lifecycle-audit";

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const result = await listOwnerEmployeeLifecycleAudit({
      employeeId: url.searchParams.get("employeeId") || undefined,
      action: url.searchParams.get("action") || undefined,
      from: url.searchParams.get("from") || undefined,
      to: url.searchParams.get("to") || undefined,
      page: Number(url.searchParams.get("page") ?? "1"),
      pageSize: Number(url.searchParams.get("pageSize") ?? "50"),
    });
    return Response.json({ success: true, ...result });
  } catch (error) {
    return errorResponse(error);
  }
}
