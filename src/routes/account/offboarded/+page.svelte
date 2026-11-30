<script lang="ts">
  import OffboardedAccountView from '$lib/components/account/OffboardedAccountView.svelte';

  let { data } = $props();
</script>

<svelte:head>
  <title>Account Offboarded | SymphoWork</title>
</svelte:head>

<OffboardedAccountView organizationName={data.organizationName} user={data.user} />
