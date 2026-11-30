<script lang="ts">
  import SvgIcon from "$lib/components/ui/Icon.svelte";
  import OwnerLifecycleAuditView from "$lib/components/employees/OwnerLifecycleAuditView.svelte";

  let { data } = $props();
  const audit = $derived(data.audit);
</script>

<div class="space-y-6">
  <div>
    <a
      href="/app/employees"
      class="inline-flex items-center gap-1.5 text-xs font-semibold text-muted transition-colors hover:text-foreground"
    >
      <SvgIcon name="ArrowLeft" class="h-3.5 w-3.5" />
      Back to Workforce Directory
    </a>
  </div>

  <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
    <div>
      <div class="flex items-center gap-2">
        <span class="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 border border-emerald-200 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
          <SvgIcon name="ShieldCheck" class="h-3.5 w-3.5 text-emerald-600" />
          Organization Owner Only
        </span>
      </div>
      <h1 class="mt-2 text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
        Employee Lifecycle Audit History
      </h1>
      <p class="mt-1 text-sm text-muted">
        Authoritative record of employee onboarding, suspensions, automatic and manual reactivations, and permanent offboarding.
      </p>
    </div>
  </div>

  <OwnerLifecycleAuditView initialEvents={audit.events} employees={audit.employees} />
</div>
