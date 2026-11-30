import {error} from '@sveltejs/kit';import {and,count,eq,sql} from 'drizzle-orm';import {tenantRead} from '$lib/server/tenant-read';import {logPerf} from '$lib/server/perf-logger';
import {approvalTasks,employees,notifications} from '$lib/server/schema';import {can} from '$lib/auth/policy';import {APPROVAL_PERMISSIONS} from '$lib/domain/rbac/permissions';
import {buildEmployeeDirectoryVisibilitySql} from '@/modules/employees/visibility';
export const load:import('./$types').PageServerLoad=async({locals})=>{
 const ctx=await locals.context;if(!ctx?.organization)error(403,'Organization access is required.');
 const canReadEmployees=can(ctx,'employee.read'),canViewApprovals=APPROVAL_PERMISSIONS.some(p=>can(ctx,p)),canViewAts=can(ctx,'ats.view');
 try{
  const metricsStart=performance.now();
  const visibilitySql=canReadEmployees?buildEmployeeDirectoryVisibilitySql({userId:ctx.user.id,roleKey:ctx.role?.key??null,platformRole:ctx.user.platformRole}):undefined;
  const initialMetrics=await tenantRead(ctx,async tx=>{
   const org=ctx.organization!.id;
   const [workforceRow,result]=await Promise.all([
    canReadEmployees
     ? tx.select({value:count()}).from(employees).where(and(eq(employees.organizationId,org),visibilitySql)).then(r=>Number(r[0]?.value??0))
     : Promise.resolve(0),
    tx.execute(sql`select
    ${canViewApprovals?sql`(select count(*)::int from ${approvalTasks} where organization_id=${org} and approver_user_id=${ctx.user.id} and status='pending')`:sql`0`} as "pendingApprovalsCount",
    (select count(*)::int from ${notifications} where organization_id=${org} and recipient_user_id=${ctx.user.id} and read_at is null) as "unreadNotificationsCount"`)
   ]);
   const metrics=result[0] as {pendingApprovalsCount:number;unreadNotificationsCount:number}|undefined;
   return{workforceCount:workforceRow,pendingApprovalsCount:Number(metrics?.pendingApprovalsCount??0),unreadNotificationsCount:Number(metrics?.unreadNotificationsCount??0)};
  });
  logPerf('DB','dashboard-metrics',performance.now()-metricsStart,'RESOLVED',200);
  return{fullName:ctx.user.fullName,canReadEmployees,canViewApprovals,canViewAts,initialMetrics};
 }catch{error(503,'Workspace metrics are unavailable.');}
};

