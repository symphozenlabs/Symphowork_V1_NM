<script lang="ts">
  import Button from "$lib/components/ui/Button.svelte";
  import LinkButton from "$lib/components/ui/LinkButton.svelte";
  import Card from "$lib/components/ui/Card.svelte";
  import CardContent from "$lib/components/ui/CardContent.svelte";
  import SvgIcon from "$lib/components/ui/Icon.svelte";
  import { mutation } from "$lib/client/api";
  import { notify } from "$lib/client/toast";
  import type { SuspensionContext } from "$lib/auth/policy";

  let {
    organizationName,
    timezone = "UTC",
    user,
    suspension = null,
  }: {
    organizationName: string;
    timezone?: string;
    user: { fullName: string; email: string };
    suspension?: SuspensionContext | null;
  } = $props();

  let loggingOut = $state(false);

  const formattedStartDate = $derived.by(() => {
    if (!suspension?.suspendedAt) return "—";
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: timezone || "UTC",
        dateStyle: "medium",
        timeStyle: "short",
      }).format(new Date(suspension.suspendedAt));
    } catch {
      return new Date(suspension.suspendedAt).toLocaleString();
    }
  });

  async function handleLogout() {
    if (loggingOut) return;
    loggingOut = true;
    try {
      await mutation("/api/auth/logout", "POST");
      window.location.assign("/login");
    } catch (e) {
      notify((e as Error).message || "Unable to sign out right now.", "error");
      loggingOut = false;
    }
  }
</script>

<div class="min-h-screen bg-gradient-to-b from-[#F7F8FB] to-[#EFF4EE] flex flex-col justify-between px-4 py-8 sm:px-6 lg:px-8">
  <header class="mx-auto w-full max-w-2xl flex items-center justify-between">
    <img src="/symphowork-logo.png" alt="SymphoWork" width="150" height="42" class="h-10 w-auto object-contain" />
    <span class="inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-900 shadow-2xs">
      <SvgIcon name="Pause" class="size-3.5 text-amber-700" />
      Read-Only Access
    </span>
  </header>

  <main class="mx-auto my-auto w-full max-w-2xl py-8">
    <Card class="overflow-hidden border-amber-300/90 bg-white shadow-[0_14px_40px_rgba(15,23,42,0.06)]">
      <div class="h-1.5 w-full bg-gradient-to-r from-amber-500 via-amber-400 to-emerald-500"></div>
      <CardContent class="p-6 sm:p-8 space-y-6">
        <div class="flex flex-col items-center text-center space-y-3">
          <div class="flex size-14 items-center justify-center rounded-2xl border border-amber-200 bg-amber-50 text-amber-700 shadow-2xs">
            <SvgIcon name="ShieldAlert" class="size-7" />
          </div>
          <div class="space-y-1.5">
            <span class="inline-flex items-center gap-1.5 rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-amber-900">
              Temporary Restriction
            </span>
            <h1 class="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
              Account Suspended
            </h1>
            <p class="text-sm sm:text-base font-semibold text-slate-800">
              Your account is currently suspended in {organizationName}.
            </p>
          </div>
        </div>

        <div class="rounded-xl border border-amber-200 bg-amber-50/70 p-4 sm:p-5 space-y-3 text-xs sm:text-sm text-amber-950">
          <p class="font-semibold text-amber-950">
            Read-Only Workspace Access
          </p>
          <p class="leading-relaxed text-amber-900">
            Your workspace access is currently restricted to read-only mode. You can sign in to view permitted records, payslips, documents, and notifications, while creating, editing, submitting, or approving changes is disabled during the suspension period.
          </p>
          {#if suspension?.scheduledReactivationDate}
            <p class="leading-relaxed text-amber-900">
              Automatic reactivation is configured: full workspace access is expected to be automatically restored after the scheduled expiry date of <strong>{suspension.scheduledReactivationDate}</strong> ({timezone}).
            </p>
          {/if}
        </div>

        {#if suspension}
          <dl class="grid gap-3 sm:grid-cols-2 rounded-xl border border-slate-200 bg-slate-50/70 p-4 text-xs">
            <div>
              <dt class="font-medium text-slate-500">Suspension Start Date</dt>
              <dd class="mt-1 font-semibold text-slate-900">{formattedStartDate} ({timezone})</dd>
            </div>
            <div>
              <dt class="font-medium text-slate-500">Scheduled Reactivation Date</dt>
              <dd class="mt-1 font-mono font-semibold text-slate-900">
                {suspension.scheduledReactivationDate} ({timezone})
              </dd>
            </div>
            {#if suspension.reason}
              <div class="sm:col-span-2 border-t border-slate-200/80 pt-3">
                <dt class="font-medium text-slate-500">Suspension Reason</dt>
                <dd class="mt-1 rounded-lg border border-slate-200/80 bg-white p-2.5 text-slate-800">
                  {suspension.reason}
                </dd>
              </div>
            {/if}
          </dl>
        {/if}

        <div class="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3 text-xs">
          <div class="min-w-0">
            <p class="font-semibold text-slate-900 truncate">{user.fullName}</p>
            <p class="font-mono text-[11px] text-slate-500 truncate">{user.email}</p>
          </div>
          <span class="shrink-0 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600">
            {organizationName}
          </span>
        </div>

        <div class="flex flex-col-reverse sm:flex-row items-center justify-between gap-3 border-t border-slate-100 pt-5">
          <Button
            type="button"
            variant="outline"
            class="w-full sm:w-auto gap-2"
            disabled={loggingOut}
            onclick={handleLogout}
          >
            <SvgIcon name="LogOut" class="size-4" />
            <span>{loggingOut ? "Signing out…" : "Sign out"}</span>
          </Button>
          <LinkButton href="/app" variant="primary" class="w-full sm:w-auto gap-2">
            <span>Continue to Read-Only Workspace</span>
            <SvgIcon name="ArrowRight" class="size-4" />
          </LinkButton>
        </div>
      </CardContent>
    </Card>
  </main>

  <footer class="mx-auto w-full max-w-2xl text-center text-xs text-slate-500">
    SymphoWork Workforce Management · Contact your organization administrator if you believe this restriction was applied in error.
  </footer>
</div>
