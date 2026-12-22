<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { DetectionEvent } from '@logtide/shared';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { logLink } from '$lib/components/siem/shared/log-link';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    matches: DetectionEvent[];
    total: number;
    loading: boolean;
    onPage: (offset: number) => void;
    pageSize?: number;
    /** Given to owners and admins: keeps the log of a match as a sample of the rule. */
    onSample?: (match: DetectionEvent, shouldMatch: boolean) => void;
  }

  let { matches, total, loading, onPage, pageSize = 20, onSample }: Props = $props();

  let pageNumber = $state(1);

  function goTo(next: number) {
    pageNumber = next;
    onPage((next - 1) * pageSize);
  }

  const snip = (s: unknown) => s as Snippet<[DetectionEvent]>;

  const columns = $derived.by<DataTableColumn<DetectionEvent>[]>(() => [
    { key: 'time', header: 'Time', class: 'whitespace-nowrap', cell: snip(timeCell) },
    { key: 'service', header: 'Service', cell: snip(serviceCell) },
    { key: 'message', header: 'Message', class: 'max-w-md', cell: snip(messageCell) },
    { key: 'severity', header: 'Severity', cell: snip(severityCell) },
    { key: 'incident', header: 'Incident', cell: snip(incidentCell) },
    { key: 'log', header: 'Log', cell: snip(logCell) },
    ...(onSample ? [{ key: 'sample', header: 'Sample', cell: snip(sampleCell) }] : []),
  ]);
</script>

{#snippet mobileRow(m: DetectionEvent)}
  <div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
    <span class="whitespace-nowrap"><Timestamp value={m.time} precision="second" /></span>
    <SeverityBadge kind="severity" value={m.severity} />
  </div>
  <p class="mt-1 font-mono text-xs text-muted-foreground">{m.service}</p>
  <p class="mt-1 line-clamp-3 break-words text-sm">{m.logMessage}</p>
  {#if m.incidentId || m.logId}
    <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1">
      {#if m.incidentId}{@render incidentCell(m)}{/if}
      {#if m.logId}{@render logCell(m)}{/if}
    </div>
  {/if}
  {#if onSample && m.logId && m.projectId}
    <div class="mt-2">{@render sampleCell(m)}</div>
  {/if}
{/snippet}

{#snippet timeCell(m: DetectionEvent)}
  <Timestamp value={m.time} precision="second" />
{/snippet}

{#snippet serviceCell(m: DetectionEvent)}
  <span class="font-mono text-xs">{m.service}</span>
{/snippet}

{#snippet messageCell(m: DetectionEvent)}
  <span class="block max-w-md truncate text-sm" title={m.logMessage}>{m.logMessage}</span>
{/snippet}

{#snippet severityCell(m: DetectionEvent)}
  <SeverityBadge kind="severity" value={m.severity} />
{/snippet}

{#snippet incidentCell(m: DetectionEvent)}
  {#if m.incidentId}
    <a href="/dashboard/incidents/{m.incidentId}" class="text-sm underline underline-offset-2 hover:text-foreground">
      Open incident
    </a>
  {:else}
    <span class="text-muted-foreground">-</span>
  {/if}
{/snippet}

{#snippet logCell(m: DetectionEvent)}
  {#if m.logId}
    <a
      href={logLink({ logId: m.logId, projectId: m.projectId, time: m.time })}
      class="text-sm underline underline-offset-2 hover:text-foreground"
    >
      View log
    </a>
  {:else}
    <span class="text-muted-foreground">-</span>
  {/if}
{/snippet}

{#snippet sampleCell(m: DetectionEvent)}
  <!-- A sample is made from the stored log, which belongs to a project. -->
  {#if m.logId && m.projectId}
    <span class="flex flex-wrap gap-2">
      <Button
        variant="outline"
        size="sm"
        class="max-md:h-11"
        aria-label="Save as a sample that must match: {m.logMessage}"
        onclick={() => onSample?.(m, true)}
      >
        Must match
      </Button>
      <Button
        variant="outline"
        size="sm"
        class="max-md:h-11"
        aria-label="Save as a sample that must not match: {m.logMessage}"
        onclick={() => onSample?.(m, false)}
      >
        Must not
      </Button>
    </span>
  {:else}
    <span class="text-muted-foreground">-</span>
  {/if}
{/snippet}

<div class="space-y-3">
  <DataTable {columns} rows={matches} rowKey={(m: DetectionEvent) => m.id} {loading} mobileRow={snip(mobileRow)}>
    {#snippet empty()}No matches in the last 7 days{/snippet}
  </DataTable>
  <Pagination page={pageNumber} {pageSize} {total} onPageChange={goTo} />
</div>
