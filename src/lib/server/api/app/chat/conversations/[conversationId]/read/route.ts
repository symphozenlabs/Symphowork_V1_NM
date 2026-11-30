import { errorResponse, AppError } from "@/lib/errors";
import { assertActiveMembership, resolveTenantContext } from "@/modules/tenancy/context";
import { markConversationAsRead } from "@/modules/collaboration/service";
import { conversationIdParamSchema } from "@/modules/collaboration/validation";

export async function POST(
  _request: Request,
  context: { params: { conversationId: string } }
) {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) {
      throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    }
    assertActiveMembership(tenant);
    const { conversationId: rawId } = context.params;
    const conversationId = conversationIdParamSchema.parse(rawId);

    const result = await markConversationAsRead({
      organizationId: tenant.organization.id,
      userId: tenant.user.id,
      conversationId,
    });

    return Response.json({
      success: true,
      lastReadAt: result.lastReadAt,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
