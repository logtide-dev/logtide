<script lang="ts">
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import UpgradeButton from '$lib/components/UpgradeButton.svelte';
  import Lock from '@lucide/svelte/icons/lock';

  interface Props {
    /** Display name of the feature, e.g. "Error tracking". */
    feature: string;
    /** Owner or admin of the current organization. */
    canManage: boolean;
  }

  let { feature, canManage }: Props = $props();
</script>

<div data-testid="feature-locked" class="mx-auto max-w-2xl px-6 py-16">
  <EmptyState
    variant="no-data"
    icon={Lock}
    title="{feature} is not included in this plan"
    description="Your data keeps being collected, so the history is there when the plan changes."
  >
    {#snippet actions()}
      <UpgradeButton {canManage} />
    {/snippet}
  </EmptyState>
</div>
