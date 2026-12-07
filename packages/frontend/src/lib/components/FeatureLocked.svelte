<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { authAPI } from '$lib/api/auth';
  import { organizationsAPI } from '$lib/api/organizations';
  import { currentOrganization } from '$lib/stores/organization';
  import { extensionUpgradeTarget } from '$lib/extensions/registry';
  import { canShowUpgradeCta } from '$lib/utils/upgrade-cta';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import Lock from '@lucide/svelte/icons/lock';

  interface Props {
    /** Display name of the feature, e.g. "Error tracking". */
    feature: string;
    /** Owner or admin of the current organization. */
    canManage: boolean;
  }

  let { feature, canManage }: Props = $props();

  let upgradeEnabled = $state(false);
  // Set when an extension provides its own upgrade / billing page.
  let upgradeTarget = $state<{ href: string } | null>(null);
  let busy = $state(false);
  let error = $state('');

  onMount(async () => {
    try {
      const cfg = await authAPI.getAuthConfig();
      upgradeEnabled = cfg.upgradeEnabled === true;
      upgradeTarget = extensionUpgradeTarget(cfg);
    } catch {
      upgradeEnabled = false;
      upgradeTarget = null;
    }
  });

  // Same rule as the Usage page: advertised handoff and owner or admin.
  const showUpgrade = $derived(
    canShowUpgradeCta(upgradeEnabled || upgradeTarget !== null, canManage ? 'admin' : null)
  );

  async function startUpgrade() {
    const org = $currentOrganization;
    if (!org || busy) return;
    if (upgradeTarget) {
      void goto(upgradeTarget.href);
      return;
    }
    busy = true;
    error = '';
    try {
      const { url } = await organizationsAPI.createUpgradeHandoff(org.id, 'upgrade');
      window.location.assign(url);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not open billing';
      busy = false;
    }
  }
</script>

<div data-testid="feature-locked" class="mx-auto max-w-2xl px-6 py-16">
  <EmptyState
    variant="no-data"
    icon={Lock}
    title="{feature} is not included in this plan"
    description="Your data keeps being collected, so the history is there when the plan changes."
  >
    {#snippet actions()}
      {#if showUpgrade}
        <Button size="sm" onclick={startUpgrade} disabled={busy}>Upgrade</Button>
      {/if}
      {#if error}
        <p class="text-sm text-destructive-text" role="alert">{error}</p>
      {/if}
    {/snippet}
  </EmptyState>
</div>
