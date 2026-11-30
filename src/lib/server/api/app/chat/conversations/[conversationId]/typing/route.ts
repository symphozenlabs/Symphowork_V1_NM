import { errorResponse, AppError } from "@/lib/errors";
import { assertActiveMembership, resolveTenantContext } from "@/modules/tenancy/context";
import { signalTyping } from "@/modules/collaboration/service";
import { conversationIdParamSchema, parseBody, signalTypingSchema } from "@/modules/collaboration/validation";

export async function POST(
  request: Request,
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
    const body = parseBody(signalTypingSchema, await request.json());

    await signalTyping({
      organizationId: tenant.organization.id,
      userId: tenant.user.id,
      conversationId,
      isTyping: body.isTyping,
    });

    return Response.json({ success: true });
  } catch (error) {
    return errorResponse(error);
  }
}
