<script lang="ts">
  import { untrack } from 'svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Button from '$lib/components/ui/button/button.svelte';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import RefreshIcon from '$lib/components/app/RefreshIcon.svelte';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { AUTO_REFRESH_OPTIONS, autoRefreshLabel, type AutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import { formatTimestamp } from '$lib/utils/datetime';

  interface Props {
    /** What `createAutoRefresh` returned for this page. */
    refresh: AutoRefresh;
    /** Turns both parts off (nothing to reload yet). */
    disabled?: boolean;
    /** Tooltip that says why it is disabled. */
    disabledReason?: string;
    /** A line in the menu, e.g. "This page updates live". */
    note?: string;
    /** Spin the icon for a reload the page runs itself, on top of `refresh.busy`. */
    busy?: boolean;
    class?: string;
  }

  let { refresh, disabled = false, disabledReason, note, busy = false, class: className = '' }: Props = $props();

  const spinning = $derived(busy || refresh.busy);
  const intervalText = $derived(refresh.intervalMs > 0 ? autoRefreshLabel(refresh.intervalMs) : '');
  const updated = $derived(
    refresh.lastUpdated ? `Last refresh ${formatTimestamp(refresh.lastUpdated, { withDate: false })}` : '',
  );

  // A load the page ran itself ends when `busy` drops. One that `refresh` ran records its own time,
  // or none when it failed.
  let pageLoading = false;
  let ownReload = false;
  $effect(() => {
    if (busy) {
      pageLoading = true;
      if (refresh.busy) ownReload = true;
      return;
    }
    if (pageLoading && !ownReload) untrack(() => refresh.markLoaded());
    pageLoading = false;
    ownReload = false;
  });
</script>

<!-- The wrapper carries the tooltip: a disabled button gets no pointer events. -->
<div
  class="inline-flex items-center {className}"
  role="group"
  aria-label="Refresh"
  title={disabled ? disabledReason : undefined}
  data-testid="refresh-control"
>
  <Button
    {@attach shortcutKey(PAGE_KEYS.refresh, 'Refresh')}
    type="button"
    variant="outline"
    size="sm"
    class="rounded-r-none border-r-0 gap-1.5"
    {disabled}
    aria-label="Refresh"
    onclick={() => void refresh.refreshNow()}
  >
    <RefreshIcon class="h-4 w-4" busy={spinning} />
    {#if intervalText}
      <span class="text-xs tabular-nums text-muted-foreground" data-testid="refresh-interval">{intervalText}</span>
    {/if}
  </Button>
  <DropdownMenu.Root>
    <DropdownMenu.Trigger {disabled}>
      {#snippet child({ props })}
        <Button
          {...props}
          type="button"
          variant="outline"
          size="sm"
          class="rounded-l-none px-2"
          aria-label="Auto-refresh options"
        >
          <ChevronDown class="h-4 w-4 opacity-70" />
        </Button>
      {/snippet}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content align="end" class="w-48">
      <DropdownMenu.Label>Auto-refresh</DropdownMenu.Label>
      <DropdownMenu.RadioGroup
        value={String(refresh.intervalMs)}
        onValueChange={(v) => refresh.setInterval(Number(v))}
      >
        {#each AUTO_REFRESH_OPTIONS as opt (opt.ms)}
          <DropdownMenu.RadioItem value={String(opt.ms)}>{opt.label}</DropdownMenu.RadioItem>
        {/each}
      </DropdownMenu.RadioGroup>
      {#if updated || note}
        <DropdownMenu.Separator />
      {/if}
      {#if updated}
        <p class="px-2 py-1.5 text-xs text-muted-foreground" data-testid="refresh-updated">{updated}</p>
      {/if}
      {#if note}
        <p class="px-2 py-1.5 text-xs text-muted-foreground" data-testid="refresh-note">{note}</p>
      {/if}
    </DropdownMenu.Content>
  </DropdownMenu.Root>
</div>
