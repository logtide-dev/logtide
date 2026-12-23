<!--
  The state of an error, an incident, an alert rule, a monitor: the same colour means the same
  everywhere (see STATE_TONES), always with a shape and a word.
-->
<script lang="ts">
  import { stateLabel, stateTone } from '$lib/utils/severity';
  import { stateIcon } from './state-icon';

  interface Props {
    state: string;
    /** The word, when the state has another name here ("Paused", "Expiring"). */
    label?: string;
    showIcon?: boolean;
    size?: 'sm' | 'md';
    testid?: string;
  }

  let { state, label, showIcon = true, size = 'sm', testid = 'state-badge' }: Props = $props();

  const Icon = $derived(stateIcon(state));
</script>

<span
  data-testid={testid}
  data-badge-state={state}
  class="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border py-0.5 text-xs font-medium {size === 'sm'
    ? 'px-1.5'
    : 'px-2.5'} {stateTone(state).badge}"
>
  {#if showIcon}<Icon class="size-3 shrink-0" aria-hidden="true" />{/if}
  {label ?? stateLabel(state)}
</span>
