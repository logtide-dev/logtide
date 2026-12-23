<!-- The incidents an entity is in: the newest three here, all of them in a side panel. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import X from '@lucide/svelte/icons/x';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import StateBadge from '$lib/components/app/StateBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import * as Sheet from '$lib/components/ui/sheet';
  import { n } from './entity-text';
  import type { EntityIncident } from './entity-summary';

  interface Props {
    name: string;
    open: EntityIncident[];
    closed: EntityIncident[];
    /** The server listed only the newest. */
    cut: boolean;
  }

  let { name, open, closed, cut }: Props = $props();

  const SHOWN = 3;
  let panel = $state(false);

  const total = $derived(open.length + closed.length);
  /** Closed ones only come forward when nothing is open. */
  const shown = $derived((open.length > 0 ? open : closed).slice(0, SHOWN));
  const allLabel = $derived(cut ? `The newest ${n(total)} incidents` : `All ${n(total)} incidents`);
  const note = $derived(
    [open.length > 0 ? `${n(open.length)} open` : 'none open', closed.length > 0 ? `${n(closed.length)} closed` : '']
      .filter(Boolean)
      .join(', ') + (cut ? ` among the newest ${n(total)}` : ''),
  );

  const asSnippet = (s: unknown) => s as Snippet;
</script>

{#snippet title()}<h2 class="font-medium">Incidents</h2>{/snippet}

{#snippet list(incidents: EntityIncident[], label: string)}
  <ul aria-label={label} class="divide-y divide-border rounded-md border text-sm">
    {#each incidents as incident (incident.id)}
      <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
        <a
          class="min-w-0 flex-1 basis-48 rounded-sm font-medium [overflow-wrap:anywhere] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:py-2"
          href="/dashboard/incidents/{incident.id}">{incident.title}</a
        >
        <StateBadge state={incident.status} />
        {#if incident.last}
          <span class="text-xs text-muted-foreground">Last detection <Timestamp value={incident.last} precision="minute" /></span>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<ListPanel label="Incidents" heading={asSnippet(title)} {note}>
  {#snippet controls()}
    {#if total > shown.length}
      <Button variant="outline" size="sm" class="max-md:h-11" aria-haspopup="dialog" onclick={() => (panel = true)}>{allLabel}</Button>
    {/if}
  {/snippet}
  {@render list(shown, open.length > 0 ? 'Newest open incidents' : 'Newest closed incidents')}
</ListPanel>

<Sheet.Root bind:open={panel}>
  <Sheet.Content class="w-full gap-4 p-4 sm:max-w-xl">
    <header class="flex items-start gap-3">
      <div class="min-w-0 flex-1">
        <Sheet.Title class="text-lg font-semibold">Incidents</Sheet.Title>
        <Sheet.Description class="text-sm [overflow-wrap:anywhere]">
          {cut ? `The newest ${n(total)} with detections of ${name}. There may be older ones.` : `Every incident with detections of ${name} that still count.`}
        </Sheet.Description>
      </div>
      <Sheet.Close>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="icon" class="size-9 shrink-0 max-md:size-11" aria-label="Close"><X aria-hidden="true" /></Button>
        {/snippet}
      </Sheet.Close>
    </header>
    {#if open.length > 0}
      <section class="space-y-2">
        <h3 class="text-sm font-medium">Open: {n(open.length)}</h3>
        {@render list(open, 'Open incidents')}
      </section>
    {/if}
    {#if closed.length > 0}
      <section class="space-y-2">
        <h3 class="text-sm font-medium">Closed: {n(closed.length)}</h3>
        {@render list(closed, 'Closed incidents')}
      </section>
    {/if}
  </Sheet.Content>
</Sheet.Root>
