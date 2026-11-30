<script lang="ts">
  import Modal from "$lib/components/ui/Modal.svelte";
  import Button from "$lib/components/ui/Button.svelte";
  import Input from "$lib/components/ui/Input.svelte";
  import SvgIcon from "$lib/components/ui/Icon.svelte";
  import { notify } from "$lib/client/toast";
  import { invalidateAll } from "$app/navigation";

  export interface ActiveSuspensionSummary {
    id: string;
    reason: string;
    suspendedAt: string;
    scheduledReactivationDate: string;
    scheduledReactivationAt: string;
  }

  let {
    open = $bindable(false),
    employee,
    organizationTimezone = "UTC",
    activeSuspension = null,
    onCompleted,
  }: {
    open?: boolean;
    employee: {
      id: string;
      employeeId: string;
      displayName: string;
      status: string;
      userId?: string | null;
    };
    organizationTimezone?: string;
    activeSuspension?: ActiveSuspensionSummary | null;
    onCompleted?: () => void | Promise<void>;
  } = $props();

  type Mode = "choose" | "offboard" | "offboard_confirm" | "suspend" | "suspend_confirm";

  let mode = $state<Mode>("choose");
  let offboardReason = $state("");
  let suspendReason = $state("");
  let reactivationDate = $state("");
  let error = $state("");
  let submitting = $state(false);

  const canSuspendEmployee = $derived(
    Boolean(employee.userId) && !activeSuspension && employee.status !== "exited"
  );

  const minFutureDate = $derived.by(() => {
    try {
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: organizationTimezone || "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      const [y, m, d] = today.split("-").map(Number);
      return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
    } catch {
      return new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    }
  });

  $effect(() => {
    if (open) {
      mode = "choose";
      offboardReason = "";
      suspendReason = "";
      reactivationDate = "";
      error = "";
      submitting = false;
    }
  });

  function closeModal() {
    if (submitting) return;
    open = false;
  }

  function proceedOffboardConfirm(e: SubmitEvent) {
    e.preventDefault();
    if (submitting) return;
    error = "";
    if (!offboardReason.trim()) {
      error = "Reason for offboarding is required.";
      return;
    }
    mode = "offboard_confirm";
  }

  function proceedSuspendConfirm(e: SubmitEvent) {
    e.preventDefault();
    if (submitting) return;
    error = "";
    if (!suspendReason.trim()) {
      error = "Suspension reason is required.";
      return;
    }
    if (!reactivationDate || reactivationDate < minFutureDate) {
      error = `Reactivation date must be a valid future date (${minFutureDate} or later in ${organizationTimezone}).`;
      return;
    }
    mode = "suspend_confirm";
  }

  async function executeOffboarding() {
    if (submitting) return;
    submitting = true;
    error = "";
    try {
      const response = await fetch(
        `/api/app/employees/${encodeURIComponent(employee.id)}/offboard`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: offboardReason.trim() }),
        }
      );
      const result = await response.json();
      if (!response.ok || !result.success) {
        error = result.error?.message ?? "Unable to offboard this employee.";
        return;
      }
      open = false;
      notify("Employee offboarded. Organization access has been permanently revoked.", "success");
      await onCompleted?.();
      await invalidateAll();
    } catch {
      error = "Could not complete offboarding. Please refresh and verify before retrying.";
    } finally {
      submitting = false;
    }
  }

  async function executeSuspension() {
    if (submitting) return;
    submitting = true;
    error = "";
    try {
      const response = await fetch(
        `/api/app/employees/${encodeURIComponent(employee.id)}/suspend`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            reason: suspendReason.trim(),
            reactivationDate,
          }),
        }
      );
      const result = await response.json();
      if (!response.ok || !result.success) {
        error = result.error?.message ?? "Unable to suspend this employee.";
        return;
      }
      open = false;
      notify(
        `Employee suspended in read-only mode until ${reactivationDate} (${organizationTimezone}).`,
        "success"
      );
      await onCompleted?.();
      await invalidateAll();
    } catch {
      error = "Could not suspend this employee. Please refresh and verify before retrying.";
    } finally {
      submitting = false;
    }
  }
</script>

<Modal
  bind:open
  title="Manage Employee Access"
  subtitle={`${employee.displayName} • ID: ${employee.employeeId}`}
  size="lg"
  preventClose={submitting}
  closeOnBackdrop={!submitting}
>
  {#if error}
    <div
      role="alert"
      class="mb-4 flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800"
    >
      <SvgIcon name="AlertCircle" class="mt-0.5 size-4 shrink-0 text-rose-600" />
      <p class="font-medium leading-relaxed">{error}</p>
    </div>
  {/if}

  {#if mode === "choose"}
    <div class="space-y-4">
      <p class="text-sm text-muted">
        Choose whether to permanently offboard this employee or temporarily suspend their workspace access to read-only mode.
      </p>
      <div class="grid gap-3 sm:grid-cols-2">
        <button
          type="button"
          class="group flex flex-col items-start gap-3 rounded-xl border border-rose-200 bg-rose-50/40 p-4 text-left transition-all hover:border-rose-400 hover:bg-rose-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose-600 cursor-pointer"
          onclick={() => {
            error = "";
            mode = "offboard";
          }}
        >
          <div class="flex size-10 items-center justify-center rounded-xl bg-rose-100 text-rose-700">
            <SvgIcon name="UserMinus" class="size-5" />
          </div>
          <div>
            <h3 class="text-sm font-bold text-slate-900">Offboarding</h3>
            <p class="mt-1 text-xs leading-relaxed text-slate-600">
              Permanently revokes organization access, ends active sessions, revokes pending invitations, and transitions employee status to exited while preserving records.
            </p>
          </div>
        </button>

        <button
          type="button"
          disabled={!canSuspendEmployee}
          class="group flex flex-col items-start gap-3 rounded-xl border border-amber-200 bg-amber-50/40 p-4 text-left transition-all hover:border-amber-400 hover:bg-amber-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer"
          onclick={() => {
            error = "";
            mode = "suspend";
          }}
        >
          <div class="flex size-10 items-center justify-center rounded-xl bg-amber-100 text-amber-700">
            <SvgIcon name="Pause" class="size-5" />
          </div>
          <div>
            <h3 class="text-sm font-bold text-slate-900">Suspend</h3>
            <p class="mt-1 text-xs leading-relaxed text-slate-600">
              Temporarily places the employee account into read-only mode until a scheduled reactivation date.
            </p>
            {#if activeSuspension}
              <p class="mt-1.5 text-[11px] font-semibold text-amber-800">
                Already suspended until {activeSuspension.scheduledReactivationDate}.
              </p>
            {:else if !employee.userId}
              <p class="mt-1.5 text-[11px] font-semibold text-slate-500">
                Unavailable until the employee activates a workspace account.
              </p>
            {/if}
          </div>
        </button>
      </div>
      <div class="flex justify-end pt-2">
        <Button type="button" variant="secondary" onclick={closeModal}>Cancel</Button>
      </div>
    </div>
  {:else if mode === "offboard"}
    <form onsubmit={proceedOffboardConfirm} class="space-y-4">
      <div class="rounded-xl border border-rose-200 bg-rose-50/70 p-3.5 text-xs text-rose-900">
        <strong>Permanent Access Removal:</strong> Offboarding permanently revokes workspace membership, terminates active sessions, and sets the employee lifecycle status to <code>exited</code>. Payroll, attendance, leave, and document history remain preserved.
      </div>

      <div class="grid gap-3 sm:grid-cols-2">
        <div>
          <span class="block text-xs font-semibold text-foreground mb-1">Employee Name</span>
          <div class="rounded-lg border border-border bg-slate-50 px-3 py-2 text-sm font-medium text-slate-800">
            {employee.displayName}
          </div>
        </div>
        <div>
          <span class="block text-xs font-semibold text-foreground mb-1">Employee ID</span>
          <div class="rounded-lg border border-border bg-slate-50 px-3 py-2 font-mono text-sm font-medium text-slate-800">
            {employee.employeeId}
          </div>
        </div>
      </div>

      <div>
        <label for="offboard-reason" class="block text-xs font-semibold text-foreground mb-1">
          Reason for Offboarding <span class="text-rose-600">*</span>
        </label>
        <textarea
          id="offboard-reason"
          required
          rows={4}
          maxlength={500}
          disabled={submitting}
          bind:value={offboardReason}
          placeholder="Document the separation or offboarding reason..."
          class="w-full rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
        ></textarea>
      </div>

      <div class="flex justify-end gap-3 pt-2">
        <Button
          type="button"
          variant="secondary"
          disabled={submitting}
          onclick={() => {
            error = "";
            mode = "choose";
          }}
        >
          Cancel
        </Button>
        <Button type="submit" variant="destructive" disabled={submitting || !offboardReason.trim()}>
          Offboard Employee
        </Button>
      </div>
    </form>
  {:else if mode === "offboard_confirm"}
    <div class="space-y-4">
      <div class="rounded-xl border border-rose-300 bg-rose-50 p-4 text-sm text-rose-950">
        <p class="font-bold">Confirm Permanent Organization-Access Removal</p>
        <p class="mt-1 text-xs leading-relaxed">
          This action is permanent. It immediately removes organization membership, revokes all active sessions and pending invitations, and marks the employee record as <strong>exited</strong>. All historical payroll, attendance, leave, and document records will be preserved.
        </p>
      </div>
      <dl class="space-y-2 rounded-xl border border-border bg-slate-50 p-3.5 text-xs">
        <div class="flex justify-between gap-4">
          <dt class="font-medium text-muted">Employee</dt>
          <dd class="font-semibold text-foreground">{employee.displayName} ({employee.employeeId})</dd>
        </div>
        <div>
          <dt class="font-medium text-muted mb-1">Offboarding Reason</dt>
          <dd class="rounded-lg border border-border/70 bg-white p-2.5 text-foreground">{offboardReason.trim()}</dd>
        </div>
      </dl>
      <div class="flex justify-end gap-3 pt-2">
        <Button
          type="button"
          variant="secondary"
          disabled={submitting}
          onclick={() => (mode = "offboard")}
        >
          Back
        </Button>
        <Button type="button" variant="destructive" disabled={submitting} onclick={executeOffboarding}>
          {submitting ? "Offboarding…" : "Confirm Permanent Offboarding"}
        </Button>
      </div>
    </div>
  {:else if mode === "suspend"}
    <form onsubmit={proceedSuspendConfirm} class="space-y-4">
      <div class="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 text-xs text-amber-950">
        <strong>Temporary Read-Only Suspension:</strong> The employee can still sign in to view permitted data, payslips, documents, and notifications, but all create, edit, delete, and approval actions will be blocked until the reactivation date.
      </div>

      <div>
        <label for="suspend-employee-name" class="block text-xs font-semibold text-foreground mb-1">
          Employee Name (Read-only)
        </label>
        <Input
          id="suspend-employee-name"
          type="text"
          value={`${employee.displayName} (${employee.employeeId})`}
          readonly
          aria-readonly="true"
          class="bg-slate-50 text-slate-700 cursor-not-allowed"
        />
      </div>

      <div>
        <label for="suspend-reason" class="block text-xs font-semibold text-foreground mb-1">
          Suspension Reason <span class="text-rose-600">*</span>
        </label>
        <textarea
          id="suspend-reason"
          required
          rows={3}
          maxlength={1000}
          disabled={submitting}
          bind:value={suspendReason}
          placeholder="Explain why this account is being suspended..."
          class="w-full rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
        ></textarea>
      </div>

      <div>
        <label for="suspend-reactivation-date" class="block text-xs font-semibold text-foreground mb-1">
          Reactivation Date <span class="text-rose-600">*</span>
        </label>
        <Input
          id="suspend-reactivation-date"
          type="date"
          required
          min={minFutureDate}
          disabled={submitting}
          bind:value={reactivationDate}
        />
        <p class="mt-1 text-[11px] text-muted">
          Automatic reactivation runs at 00:00 in organization timezone (<strong>{organizationTimezone}</strong>).
        </p>
      </div>

      <div class="flex justify-end gap-3 pt-2">
        <Button
          type="button"
          variant="secondary"
          disabled={submitting}
          onclick={() => {
            error = "";
            mode = "choose";
          }}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={submitting || !suspendReason.trim() || !reactivationDate}
        >
          Suspend Employee
        </Button>
      </div>
    </form>
  {:else if mode === "suspend_confirm"}
    <div class="space-y-4">
      <div class="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950">
        <p class="font-bold">Confirm Account Suspension</p>
        <p class="mt-1 text-xs leading-relaxed">
          The employee will retain <strong>read-only access</strong> until the scheduled reactivation date, at which point normal workspace access will automatically resume.
        </p>
      </div>
      <dl class="space-y-2 rounded-xl border border-border bg-slate-50 p-3.5 text-xs">
        <div class="flex justify-between gap-4">
          <dt class="font-medium text-muted">Employee</dt>
          <dd class="font-semibold text-foreground">{employee.displayName} ({employee.employeeId})</dd>
        </div>
        <div class="flex justify-between gap-4">
          <dt class="font-medium text-muted">Scheduled Reactivation Date</dt>
          <dd class="font-mono font-semibold text-foreground">{reactivationDate} ({organizationTimezone})</dd>
        </div>
        <div>
          <dt class="font-medium text-muted mb-1">Suspension Reason</dt>
          <dd class="rounded-lg border border-border/70 bg-white p-2.5 text-foreground">{suspendReason.trim()}</dd>
        </div>
      </dl>
      <div class="flex justify-end gap-3 pt-2">
        <Button
          type="button"
          variant="secondary"
          disabled={submitting}
          onclick={() => (mode = "suspend")}
        >
          Back
        </Button>
        <Button type="button" disabled={submitting} onclick={executeSuspension}>
          {submitting ? "Suspending…" : "Confirm Suspension"}
        </Button>
      </div>
    </div>
  {/if}
</Modal>
