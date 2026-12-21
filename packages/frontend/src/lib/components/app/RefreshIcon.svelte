<script lang="ts">
  import { untrack } from 'svelte';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';

  interface Props {
    /** The reload is running. */
    busy?: boolean;
    class?: string;
  }

  let { busy = false, class: className = 'size-4' }: Props = $props();

  let el = $state<HTMLElement | null>(null);
  let spinning = $state(false);

  const start = () => (spinning = true);

  // The press itself starts it: an answer in a few milliseconds would otherwise show nothing at all.
  $effect(() => {
    const button = el?.closest('button');
    button?.addEventListener('click', start);
    return () => button?.removeEventListener('click', start);
  });

  $effect(() => {
    if (busy) untrack(start);
  });

  /** Stops only at the end of a turn, so the icon never jumps back. */
  function onTurn() {
    if (!busy) spinning = false;
  }
</script>

<span
  bind:this={el}
  class="inline-flex shrink-0"
  data-spinning={spinning ? '' : undefined}
  onanimationiteration={onTurn}
  aria-hidden="true"
>
  <!-- The icon turns, not the span: a margin in `class` would move the centre of the span. -->
  <RefreshCw class="{className} {spinning ? 'animate-[spin_700ms_linear_infinite] motion-reduce:animate-none' : ''}" />
</span>
