import { errorResponse, AppError } from "@/lib/errors";
import { assertActiveMembership, resolveTenantContext } from "@/modules/tenancy/context";
import { createConversation, listConversations } from "@/modules/collaboration/service";
import { createConversationSchema, parseBody } from "@/modules/collaboration/validation";

export async function GET() {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    const conversations = await listConversations({
      organizationId: tenant.organization.id,
      userId: tenant.user.id,
    });
    const unreadConversationCount = conversations.filter((c) => (c.unreadCount ?? 0) > 0).length;
    return Response.json({ success: true, conversations, unreadConversationCount });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const tenant = await resolveTenantContext();
    if (!tenant.organization) throw new AppError("FORBIDDEN", "Organization context is required.", 403);
    assertActiveMembership(tenant);
    const body = parseBody(createConversationSchema, await request.json());
    const conversation = await createConversation({
      organizationId: tenant.organization.id,
      userId: tenant.user.id,
      type: body.type,
      name: body.name,
      employeeIds: body.employeeIds,
    });
    return Response.json({ success: true, conversation }, { status: 201 });
  } catch (error) {
    return errorResponse(error);
  }
}

