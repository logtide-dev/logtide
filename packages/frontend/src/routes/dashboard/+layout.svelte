<script lang="ts">
  import AppLayout from '$lib/components/AppLayout.svelte';
  import RequireOrganization from '$lib/components/RequireOrganization.svelte';
  import DashboardErrorState from '$lib/components/shell/DashboardErrorState.svelte';
  import ResetOnNavigate from '$lib/components/shell/ResetOnNavigate.svelte';
  import { createBoundaryHandler } from '@logtide/sveltekit';
  import { preferencesLoading } from '$lib/stores/account-preferences';

  const onerror = createBoundaryHandler('Dashboard');
</script>

<AppLayout>
  <RequireOrganization>
    <svelte:boundary {onerror}>
      {#if $preferencesLoading}
        <!-- First load of this account here: nothing is drawn in another zone first. -->
        <p class="p-6 text-sm text-muted-foreground" role="status">Loading your preferences...</p>
      {:else}
        <slot />
      {/if}
      {#snippet failed(error, reset)}
        <ResetOnNavigate {reset} />
        <DashboardErrorState {error} {reset} />
      {/snippet}
    </svelte:boundary>
  </RequireOrganization>
</AppLayout>
