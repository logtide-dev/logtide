<script lang="ts">
  import { levelTone, severityTone, levelLabel, severityLabel } from '$lib/utils/severity';
  import StateBadge from './StateBadge.svelte';

  interface Props {
    kind: 'level' | 'severity' | 'state';
    value: string;
  }

  let { kind, value }: Props = $props();

  const tone = $derived(kind === 'level' ? levelTone(value) : severityTone(value));
  const label = $derived(kind === 'level' ? levelLabel(value) : severityLabel(value));
</script>

{#if kind === 'state'}
  <StateBadge state={value} testid="severity-badge" />
{:else}
  <span
    data-testid="severity-badge"
    class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium {tone.badge}"
  >
    <span class="size-1.5 rounded-full {tone.dot}" aria-hidden="true"></span>
    {label}
  </span>
{/if}
