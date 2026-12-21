<script lang="ts">
  // Test harness: createAutoRefresh needs a component to live in. Renders the control when asked.
  import { createAutoRefresh, type AutoRefresh, type AutoRefreshOptions } from './auto-refresh.svelte';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';

  interface Props {
    options: AutoRefreshOptions;
    onReady?: (r: AutoRefresh) => void;
    control?: boolean;
    note?: string;
    disabled?: boolean;
    disabledReason?: string;
    busy?: boolean;
  }
  let { options, onReady, control = false, note, disabled = false, disabledReason, busy = false }: Props = $props();

  // Tests flip this to make the page "disabled" reactively.
  let off = $state(false);
  export function setOff(v: boolean) {
    off = v;
  }

  // svelte-ignore state_referenced_locally
  const refresh = createAutoRefresh({ ...options, disabled: () => off || (options.disabled?.() ?? false) });
  // svelte-ignore state_referenced_locally
  onReady?.(refresh);
</script>

{#if control}
  <RefreshControl {refresh} {note} {disabled} {disabledReason} {busy} />
{/if}
