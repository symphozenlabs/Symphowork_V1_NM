<script lang="ts">
  import Button from "$lib/components/ui/Button.svelte";
  import Card from "$lib/components/ui/Card.svelte";
  import CardContent from "$lib/components/ui/CardContent.svelte";
  import SvgIcon from "$lib/components/ui/Icon.svelte";
  import { mutation } from "$lib/client/api";
  import { notify } from "$lib/client/toast";

  let {
    organizationName,
    user,
  }: {
    organizationName: string;
    user: { fullName: string; email: string };
  } = $props();

  let loggingOut = $state(false);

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
  <header class="mx-auto w-full max-w-xl flex items-center justify-between">
    <img src="/symphowork-logo.png" alt="SymphoWork" width="150" height="42" class="h-10 w-auto object-contain" />
    <span class="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-600 shadow-2xs">
      <SvgIcon name="Lock" class="size-3.5 text-slate-500" />
      Account Status
    </span>
  </header>

  <main class="mx-auto my-auto w-full max-w-xl py-8">
    <Card class="overflow-hidden border-rose-200/80 bg-white shadow-[0_14px_40px_rgba(15,23,42,0.06)]">
      <div class="h-1.5 w-full bg-gradient-to-r from-rose-500 via-rose-400 to-amber-400"></div>
      <CardContent class="p-6 sm:p-8 space-y-6">
        <div class="flex flex-col items-center text-center space-y-3">
          <div class="flex size-14 items-center justify-center rounded-2xl border border-rose-200 bg-rose-50 text-rose-700 shadow-2xs">
            <SvgIcon name="UserX" class="size-7" />
          </div>
          <div class="space-y-1.5">
            <span class="inline-flex items-center gap-1.5 rounded-full border border-rose-200 bg-rose-50 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-rose-800">
              Access Revoked
            </span>
            <h1 class="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
              Account Offboarded
            </h1>
          </div>
        </div>

        <div class="rounded-xl border border-rose-200/70 bg-rose-50/50 p-4 sm:p-5 text-center space-y-2">
          <p class="text-sm sm:text-base font-semibold text-slate-900">
            Your account has been offboarded from {organizationName}.
          </p>
          <p class="text-xs sm:text-sm leading-relaxed text-slate-600">
            You no longer have access to this organization&apos;s workspace. Please contact your organization administrator if you need further assistance.
          </p>
        </div>

        <div class="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/80 px-4 py-3 text-xs">
          <div class="min-w-0">
            <p class="font-semibold text-slate-900 truncate">{user.fullName}</p>
            <p class="font-mono text-[11px] text-slate-500 truncate">{user.email}</p>
          </div>
          <span class="shrink-0 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600">
            {organizationName}
          </span>
        </div>

        <div class="flex flex-col sm:flex-row items-center justify-end gap-3 border-t border-slate-100 pt-5">
          <Button
            type="button"
            variant="primary"
            class="w-full sm:w-auto gap-2"
            disabled={loggingOut}
            onclick={handleLogout}
          >
            <SvgIcon name="LogOut" class="size-4" />
            <span>{loggingOut ? "Signing out…" : "Sign out"}</span>
          </Button>
        </div>
      </CardContent>
    </Card>
  </main>

  <footer class="mx-auto w-full max-w-xl text-center text-xs text-slate-500">
    SymphoWork Workforce Management · Historical employment records remain safely preserved by your organization.
  </footer>
</div>
