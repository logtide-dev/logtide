<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { adminAPI, type IngestionRange, type IngestionStats } from '$lib/api/admin';
  import { authStore } from '$lib/stores/auth';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { formatBytes, formatCompact, formatCount } from '$lib/utils/format-number';
  import { formatTimestamp } from '$lib/utils/datetime';
  import { stateTone } from '$lib/utils/severity';
  import { createLatestGuard } from '$lib/components/admin/latest-request';
  import {
    INGESTION_RANGES,
    changeText,
    formatRate,
    ingestionRange,
    problemRows,
    totalBytes,
  } from '$lib/components/admin/ingestion-view';
  import IngestionVolumeChart from '$lib/components/admin/IngestionVolumeChart.svelte';
  import IngestionSourcesTable from '$lib/components/admin/IngestionSourcesTable.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import RefreshIcon from '$lib/components/app/RefreshIcon.svelte';
  import TimeRangeButtons from '$lib/components/TimeRangeButtons.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Card, CardContent, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Skeleton } from '$lib/components/ui/skeleton';

  const REFRESH_MS = 30_000;

  const range = $derived(ingestionRange(page.url.searchParams.get('range')));
  let unit = $state<'bytes' | 'events'>('bytes');
  let stats = $state<IngestionStats | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(false);
  let lastRefreshed = $state<Date | null>(null);
  const guard = createLatestGuard();

  async function load(value: IngestionRange, background = false) {
    const ticket = guard.begin();
    if (!background) loading = true;
    try {
      const next = await adminAPI.getIngestionStats(value);
      if (!guard.isCurrent(ticket)) return;
      stats = next;
      error = null;
      lastRefreshed = new Date();
    } catch (e) {
      if (!guard.isCurrent(ticket)) return;
      error = e instanceof Error ? e.message : 'Failed to load ingestion';
    } finally {
      if (guard.isCurrent(ticket)) loading = false;
    }
  }

  $effect(() => {
    const value = range.value;
    if ($authStore.user?.is_admin !== true) return;
    untrack(() => void load(value));
  });

  let timer: ReturnType<typeof setInterval> | undefined;
  onMount(() => {
    timer = setInterval(() => {
      // The long ranges barely move in half a minute and read much more.
      if (range.seconds <= 86_400 && !loading) void load(range.value, true);
    }, REFRESH_MS);
  });
  onDestroy(() => {
    clearInterval(timer);
    guard.cancel();
  });

  function setRange(value: string) {
    const url = new URL(page.url);
    url.searchParams.set('range', value);
    void goto(url, { replaceState: true, keepFocus: true, noScroll: true });
  }

  // While another range loads, its numbers must not show under the new label.
  const shown = $derived(stats?.range === range.value ? stats : null);
  const problems = $derived(shown ? problemRows(shown.problems) : []);
  const bytes = $derived(shown ? totalBytes(shown.current) : 0);
  const received = $derived(
    shown ? bytes + shown.current.logs.events + shown.current.spans.events + shown.current.metrics.events > 0 : false,
  );

  const signals = $derived(
    shown
      ? [
          { title: 'Logs', unit: 'logs', now: shown.current.logs, before: shown.previous.logs },
          { title: 'Spans', unit: 'spans', now: shown.current.spans, before: shown.previous.spans },
          { title: 'Metrics', unit: 'datapoints', now: shown.current.metrics, before: shown.previous.metrics },
        ]
      : [],
  );
  const lists = $derived([
    { id: 'top-orgs', title: 'Top organizations by data', kind: 'organization' as const, rows: shown?.organizations ?? [] },
    { id: 'top-projects', title: 'Top projects by data', kind: 'project' as const, rows: shown?.projects ?? [] },
  ]);
</script>

<svelte:head>
  <title>Ingestion - LogTide</title>
</svelte:head>

{#snippet card(title: string, value: string, lines: Array<string | null>)}
  <Card>
    <CardHeader class="pb-2"><CardTitle class="text-sm font-medium">{title}</CardTitle></CardHeader>
    <CardContent>
      <div class="text-2xl font-bold tabular-nums">{value}</div>
      {#each lines.filter((l) => l !== null) as line (line)}
        <p class="text-xs text-muted-foreground">{line}</p>
      {/each}
    </CardContent>
  </Card>
{/snippet}

<div class="space-y-6">
  <PageHeader title="Ingestion" appliesTo="instance" description="Logs, spans and metrics received by the whole instance">
    {#snippet actions()}
      {#if lastRefreshed}
        <span class="text-xs text-muted-foreground">Updated {formatTimestamp(lastRefreshed, { precision: 'second' })}</span>
      {/if}
      <Button
        {@attach shortcutKey(PAGE_KEYS.refresh, 'Refresh')}
        variant="outline"
        size="sm"
        onclick={() => load(range.value)}
        disabled={loading}
      >
        <RefreshIcon class="mr-1.5 h-3.5 w-3.5" busy={loading} />
        Refresh
      </Button>
    {/snippet}
  </PageHeader>

  <TimeRangeButtons
    options={INGESTION_RANGES.map(({ value, label }) => ({ value, label }))}
    value={range.value}
    onChange={setRange}
  />

  {#if error && !shown}
    <EmptyState variant="error" title="Could not load ingestion" description={error}>
      {#snippet actions()}
        <Button onclick={() => load(range.value)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else}
    {#if error}
      <p role="status" class="rounded-lg border border-border bg-muted px-4 py-2 text-sm">
        The last refresh failed: {error}. Showing the last data available.
      </p>
    {/if}
    {#if shown && !shown.meteringEnabled}
      <p role="status" class="rounded-lg border border-border bg-muted px-4 py-2 text-sm">
        Metering is off on this instance, so volumes are not recorded. Set <code>METERING_ENABLED=true</code> to see them here.
      </p>
    {/if}

    <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {#if !shown}
        {#each [1, 2, 3, 4] as n (n)}<Skeleton class="h-32 w-full" />{/each}
      {:else}
        {@render card('All data', formatBytes(bytes), [
          `${range.label}, size as received`,
          changeText(bytes, totalBytes(shown.previous), range.previous),
        ])}
        {#each signals as s (s.title)}
          {@render card(s.title, `${formatRate(s.now.events, range.seconds)} /s`, [
            `${formatCompact(s.now.events)} ${s.unit}, ${formatBytes(s.now.bytes)}`,
            changeText(s.now.events, s.before.events, range.previous),
          ])}
        {/each}
      {/if}
    </div>

    <Card>
      <CardHeader class="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-2">
        <CardTitle class="text-sm font-medium">Volume over time</CardTitle>
        <TimeRangeButtons
          ariaLabel="Unit"
          options={[{ value: 'bytes', label: 'Bytes' }, { value: 'events', label: 'Events' }]}
          value={unit}
          onChange={(v) => (unit = v as 'bytes' | 'events')}
        />
      </CardHeader>
      <CardContent>
        {#if !shown}
          <Skeleton class="h-[300px] w-full" />
        {:else if !received}
          <p class="flex h-[300px] items-center justify-center text-sm text-muted-foreground">Nothing received in this range.</p>
        {:else}
          <IngestionVolumeChart stats={shown} {unit} />
        {/if}
      </CardContent>
    </Card>

    <div class="space-y-6">
      {#each lists as l (l.id)}
        <section class="min-w-0 space-y-2" aria-labelledby="{l.id}-heading">
          <h2 id="{l.id}-heading" class="text-sm font-medium">{l.title}</h2>
          <IngestionSourcesTable kind={l.kind} rows={l.rows} loading={!shown} emptyText="Nothing received in this range." showLast />
        </section>
      {/each}
    </div>

    <section class="space-y-2" aria-labelledby="problems-heading">
      <h2 id="problems-heading" class="text-sm font-medium">Problems</h2>
      <Card>
        <CardContent class="py-1">
          {#if !shown}
            <Skeleton class="my-3 h-10 w-full" />
          {:else if problems.length === 0}
            <p class="py-4 text-sm text-muted-foreground">No problems in this range.</p>
          {:else}
            <ul class="divide-y divide-border" data-testid="ingestion-problems">
              {#each problems as p (p.type)}
                <li class="flex items-start justify-between gap-4 py-3 text-sm">
                  <div class="min-w-0">
                    <p class="font-medium">{p.label}</p>
                    <p class="text-xs text-muted-foreground">{p.help}</p>
                    {#if p.projects.length > 0}
                      <p class="mt-1 flex flex-wrap gap-x-3 text-xs">
                        {#each p.projects as project (project.id)}
                          <span>
                            {#if project.name === null}
                              <span class="text-muted-foreground">Deleted project</span>
                            {:else}
                              <a class="text-primary hover:underline" href="/dashboard/admin/projects/{project.id}">{project.name}</a>
                            {/if}
                            <span class="tabular-nums text-muted-foreground">{formatCompact(project.count)}</span>
                          </span>
                        {/each}
                      </p>
                    {/if}
                  </div>
                  <span class="font-semibold tabular-nums {p.alarm ? stateTone('down').text : ''}">{formatCount(p.count)}</span>
                </li>
              {/each}
            </ul>
          {/if}
        </CardContent>
      </Card>
    </section>
  {/if}
</div>
