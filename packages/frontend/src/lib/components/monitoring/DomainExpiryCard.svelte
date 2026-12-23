<script lang="ts">
  import Button from '$lib/components/ui/button/button.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import type { MonitorDetail } from '$lib/api/monitoring';
  import { daysLeftLabel } from './monitor-meta';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    detail: MonitorDetail | null;
    /** Set for whoever can edit the monitor. */
    onEnterDate?: () => void;
  }

  let { detail, onEnterDate }: Props = $props();

  const SOURCES = { rdap: 'Registry (RDAP)', whois: 'Registry (WHOIS)', manual: 'Entered by hand' } as const;

  const PROBLEMS = {
    not_published: 'The registry publishes no expiry date for this domain.',
    not_found: 'The registry does not list this domain.',
    unavailable: 'The registry did not answer, or its answer could not be read.',
  } as const;

  const problem = $derived(detail?.lookup && detail.lookup !== 'ok' ? detail.lookup : null);
  // The expiry day is a date in UTC, whatever the display time zone.
  const day = $derived(detail?.expiresAt?.slice(0, 10) ?? null);
</script>

<div class="rounded-lg border bg-card p-4 text-sm" data-testid="domain-detail">
  {#if !detail}
    <p class="text-muted-foreground">Not checked yet.</p>
  {:else}
    <p class="font-medium">
      {day ? daysLeftLabel(detail.daysRemaining) : 'Expiry date unknown'}
    </p>
    {#if day}
      <dl class="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 text-xs sm:grid-cols-3">
        <div>
          <dt class="text-muted-foreground">Expires</dt>
          <dd>{day}</dd>
        </div>
        {#if detail.source}
          <div>
            <dt class="text-muted-foreground">Source</dt>
            <dd>{SOURCES[detail.source]}</dd>
          </div>
        {/if}
        {#if detail.readAt}
          <div>
            <dt class="text-muted-foreground">Read</dt>
            <dd><Timestamp value={detail.readAt} precision="minute" /></dd>
          </div>
        {/if}
      </dl>
    {/if}
    {#if problem === 'not_published' && detail.source !== 'manual'}
      <Notice tone="warning" compact class="mt-3" text="{PROBLEMS.not_published} Edit the monitor to enter the date, or no notice will be sent.">
        {#snippet actions()}
          {#if onEnterDate}<Button size="sm" variant="outline" class="h-8 max-md:h-11" onclick={onEnterDate}>Enter the date</Button>{/if}
        {/snippet}
      </Notice>
    {:else if problem && detail.source !== 'manual'}
      <p class="mt-2 text-xs text-muted-foreground" role="status">
        {PROBLEMS[problem]}
        {#if day && problem === 'unavailable'}
          This is the last date read. Notices still follow it for 3 days after it was read.
        {:else if day}
          This is the last date read.
        {:else}
          Edit the monitor to enter the date by hand.
        {/if}
      </p>
    {/if}
  {/if}
</div>
