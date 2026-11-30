<script lang="ts">
  import SuspendedAccountView from '$lib/components/account/SuspendedAccountView.svelte';

  let { data } = $props();
</script>

<svelte:head>
  <title>Account Suspended | SymphoWork</title>
</svelte:head>

<SuspendedAccountView
  organizationName={data.organizationName}
  timezone={data.timezone}
  user={data.user}
  suspension={data.suspension}
/>
