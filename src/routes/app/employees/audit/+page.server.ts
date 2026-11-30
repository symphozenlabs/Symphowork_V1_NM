import { redirect } from "@sveltejs/kit";
import { isOrganizationOwnerContext, listOwnerEmployeeLifecycleAudit } from "@/modules/employees/lifecycle-audit";

export const load: import("./$types").PageServerLoad = async ({ locals }) => {
  const c = (await locals.context)!;
  if (!isOrganizationOwnerContext({
    user: c.user,
    membership: c.membership,
    organization: c.organization,
    role: c.role,
  })) {
    redirect(303, "/app");
  }

  const audit = await listOwnerEmployeeLifecycleAudit({ page: 1, pageSize: 50 });
  return {
    audit,
  };
};
