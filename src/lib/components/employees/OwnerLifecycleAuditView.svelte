<script lang="ts">
  import { untrack } from "svelte";
  import Card from "$lib/components/ui/Card.svelte";
  import CardHeader from "$lib/components/ui/CardHeader.svelte";
  import CardTitle from "$lib/components/ui/CardTitle.svelte";
  import CardContent from "$lib/components/ui/CardContent.svelte";
  import Button from "$lib/components/ui/Button.svelte";
  import Input from "$lib/components/ui/Input.svelte";
  import SvgIcon from "$lib/components/ui/Icon.svelte";
  import { api } from "$lib/client/api";

  export type LifecycleAuditEvent = {
    id: string;
    employeeUuid: string;
    employeeId: string;
    employeeName: string;
    currentEmployeeStatus: string;
    action: string;
    actorId: string | null;
    actorName: string | null;
    actorEmail: string | null;
    actorUnavailable: boolean;
    reason: string | null;
    previousStatus: string | null;
    newStatus: string | null;
    previousMembershipStatus: string | null;
    newMembershipStatus: string | null;
    suspensionStartDate: string | null;
    scheduledReactivationDate: string | null;
    scheduledReactivationAt: string | null;
    actualReactivatedAt: string | null;
    offboardedAt: string | null;
    eventTimestamp: string;
  };

  export type AuditEmployeeOption = {
    id: string;
    displayName: string;
    employeeId: string;
    status: string;
  };

  let {
    initialEvents = [],
    employees = [],
  }: {
    initialEvents?: LifecycleAuditEvent[];
    employees?: AuditEmployeeOption[];
  } = $props();

  let events = $state<LifecycleAuditEvent[]>(untrack(() => initialEvents));
  let employeeId = $state("");
  let action = $state("");
  let from = $state("");
  let to = $state("");
  let loading = $state(false);
  let error = $state("");

  const actionLabels: Record<string, string> = {
    joining: "Employee Onboarded (Joined)",
    onboarding_completed: "Onboarding Completed",
    admin_provisioned: "Owner Record Provisioned",
    employee_suspended: "Employee Suspended",
    employee_auto_reactivated: "Automatically Reactivated",
    employee_manual_reactivated: "Manually Reactivated",
    employee_offboarded: "Employee Offboarded",
  };

  function actionBadgeClass(evtAction: string): string {
    switch (evtAction) {
      case "employee_offboarded":
        return "border-rose-200 bg-rose-50 text-rose-800";
      case "employee_suspended":
        return "border-amber-200 bg-amber-50 text-amber-800";
      case "employee_auto_reactivated":
      case "employee_manual_reactivated":
        return "border-emerald-200 bg-emerald-50 text-emerald-800";
      default:
        return "border-slate-200 bg-slate-50 text-slate-700";
    }
  }

  function formatDateTime(value: string | null | undefined): string {
    if (!value) return "—";
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
  }

  async function applyFilters(e?: SubmitEvent) {
    e?.preventDefault();
    loading = true;
    error = "";
    try {
      const params = new URLSearchParams();
      if (employeeId) params.set("employeeId", employeeId);
      if (action) params.set("action", action);
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      const data = await api<{ events: LifecycleAuditEvent[] }>(
        `/api/app/employees/audit?${params.toString()}`
      );
      events = data.events;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "Unable to load lifecycle audit history.";
    } finally {
      loading = false;
    }
  }

  function resetFilters() {
    employeeId = "";
    action = "";
    from = "";
    to = "";
    void applyFilters();
  }
</script>

<div class="space-y-6">
  <Card class="border-border/80 bg-surface shadow-xs">
    <CardHeader class="border-b border-border/50 pb-4">
      <div class="flex items-center gap-2.5">
        <div class="flex h-9 w-9 items-center justify-center rounded-xl bg-primary/10 text-primary">
          <SvgIcon name="History" class="size-4.5" />
        </div>
        <div>
          <CardTitle class="text-base font-bold">Filter Lifecycle Events</CardTitle>
          <p class="text-xs text-muted">
            Owner-exclusive audit log for employee onboarding, suspension, reactivation, and offboarding.
          </p>
        </div>
      </div>
    </CardHeader>
    <CardContent class="pt-4">
      <form onsubmit={applyFilters} class="grid gap-3 md:grid-cols-5 items-end">
        <label class="grid gap-1 text-xs font-semibold text-foreground">
          Employee
          <select
            bind:value={employeeId}
            class="h-10 rounded-lg border border-border bg-surface px-3 text-sm"
          >
            <option value="">All employees</option>
            {#each employees as emp}
              <option value={emp.id}>{emp.displayName} ({emp.employeeId})</option>
            {/each}
          </select>
        </label>

        <label class="grid gap-1 text-xs font-semibold text-foreground">
          Action
          <select
            bind:value={action}
            class="h-10 rounded-lg border border-border bg-surface px-3 text-sm"
          >
            <option value="">All lifecycle actions</option>
            <option value="joining">Employee Onboarded (Joined)</option>
            <option value="onboarding_completed">Onboarding Completed</option>
            <option value="employee_suspended">Employee Suspended</option>
            <option value="employee_auto_reactivated">Automatically Reactivated</option>
            <option value="employee_manual_reactivated">Manually Reactivated</option>
            <option value="employee_offboarded">Employee Offboarded</option>
          </select>
        </label>

        <label class="grid gap-1 text-xs font-semibold text-foreground">
          From Date
          <Input type="date" bind:value={from} />
        </label>

        <label class="grid gap-1 text-xs font-semibold text-foreground">
          To Date
          <Input type="date" bind:value={to} />
        </label>

        <div class="flex gap-2">
          <Button type="submit" size="sm" disabled={loading}>
            {loading ? "Filtering…" : "Apply"}
          </Button>
          <Button type="button" size="sm" variant="secondary" disabled={loading} onclick={resetFilters}>
            Reset
          </Button>
        </div>
      </form>
    </CardContent>
  </Card>

  {#if error}
    <p role="alert" class="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
      {error}
    </p>
  {/if}

  <Card class="border-border/80 bg-surface shadow-xs overflow-hidden">
    <CardHeader class="border-b border-border/50 pb-3 flex flex-row items-center justify-between">
      <CardTitle class="text-base font-bold">Employee Lifecycle Audit Log</CardTitle>
      <span class="rounded-md border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
        {events.length} {events.length === 1 ? "event" : "events"}
      </span>
    </CardHeader>
    <CardContent class="p-0">
      {#if !events.length}
        <p class="p-6 text-sm text-muted">No employee lifecycle events match the current filters.</p>
      {:else}
        <div class="overflow-x-auto">
          <table class="min-w-full divide-y divide-border/70 text-xs">
            <thead class="bg-slate-50/80 text-left text-[11px] font-bold uppercase tracking-wider text-slate-600">
              <tr>
                <th class="px-4 py-3">Employee</th>
                <th class="px-4 py-3">Action</th>
                <th class="px-4 py-3">Actor</th>
                <th class="px-4 py-3">Reason</th>
                <th class="px-4 py-3">Status Change</th>
                <th class="px-4 py-3">Suspension / Reactivation / Exit Dates</th>
                <th class="px-4 py-3">Event Timestamp</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-border/60 bg-white">
              {#each events as event (event.id)}
                <tr class="hover:bg-slate-50/60 align-top">
                  <td class="px-4 py-3">
                    <div class="font-semibold text-slate-900">{event.employeeName}</div>
                    <div class="font-mono text-[11px] text-muted">{event.employeeId}</div>
                  </td>
                  <td class="px-4 py-3">
                    <span class={`inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${actionBadgeClass(event.action)}`}>
                      {actionLabels[event.action] ?? event.action}
                    </span>
                  </td>
                  <td class="px-4 py-3">
                    {#if event.actorUnavailable}
                      <span class="italic text-muted">Actor unavailable</span>
                    {:else}
                      <div class="font-medium text-slate-900">{event.actorName}</div>
                      <div class="font-mono text-[10px] text-muted">{event.actorId}</div>
                    {/if}
                  </td>
                  <td class="px-4 py-3 max-w-xs text-slate-700">
                    {event.reason ?? "—"}
                  </td>
                  <td class="px-4 py-3 font-mono text-[11px]">
                    {#if event.previousStatus || event.newStatus}
                      <span>{event.previousStatus ?? "—"} → {event.newStatus ?? "—"}</span>
                    {:else}
                      <span>—</span>
                    {/if}
                    {#if event.previousMembershipStatus || event.newMembershipStatus}
                      <div class="text-[10px] text-muted">
                        access: {event.previousMembershipStatus ?? "—"} → {event.newMembershipStatus ?? "—"}
                      </div>
                    {/if}
                  </td>
                  <td class="px-4 py-3 space-y-0.5 text-[11px] text-slate-700">
                    {#if event.suspensionStartDate}
                      <div><strong>Suspended:</strong> {formatDateTime(event.suspensionStartDate)}</div>
                    {/if}
                    {#if event.scheduledReactivationDate}
                      <div><strong>Scheduled Reactivation:</strong> {event.scheduledReactivationDate}</div>
                    {/if}
                    {#if event.actualReactivatedAt}
                      <div><strong>Actual Reactivation:</strong> {formatDateTime(event.actualReactivatedAt)}</div>
                    {/if}
                    {#if event.offboardedAt}
                      <div><strong>Offboarded:</strong> {formatDateTime(event.offboardedAt)}</div>
                    {/if}
                    {#if !event.suspensionStartDate && !event.scheduledReactivationDate && !event.actualReactivatedAt && !event.offboardedAt}
                      <span>—</span>
                    {/if}
                  </td>
                  <td class="px-4 py-3 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                    {formatDateTime(event.eventTimestamp)}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </CardContent>
  </Card>
</div>
