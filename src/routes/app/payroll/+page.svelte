<script lang="ts">
import SvgIcon from "$lib/components/ui/Icon.svelte";
import LinkButton from "$lib/components/ui/LinkButton.svelte";
import PayrollDashboard from "$lib/components/payroll/PayrollDashboard.svelte";

let { data } = $props();
</script>
<div class="space-y-6">
      
      <div class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 class="text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
            Payroll
          </h1>
          <p class="mt-1 text-sm text-muted">
            Prepare monthly payroll, review employee calculations, record payments and open paid payslips.
          </p>
        </div>

        {#if data.canViewMyPayslips}<div class="shrink-0">
          <LinkButton variant="secondary" size="sm" class="gap-1.5" href="/app/payroll/payslips">
              <SvgIcon name="FileText" class="h-4 w-4" />
              <span>My Payslips</span>
            </LinkButton>
        </div>{/if}
      </div>

      
      <PayrollDashboard canMarkPaid={data.canMarkPaid} canViewMyPayslips={data.canViewMyPayslips} />
    </div>
