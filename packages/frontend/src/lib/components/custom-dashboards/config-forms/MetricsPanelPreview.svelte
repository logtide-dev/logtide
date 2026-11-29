<!--
  Live preview of a `metrics` panel while its config is edited: runs the draft
  query over the panel time range with the dashboard's current variable values,
  debounced, and draws it the way the panel will.

  Props:
    config          the draft MetricsPanelConfig
    organizationId  organization of the dashboard
    variables       current variable values by name (null = All)
    project         project chosen in the dashboard's project variable (null = none or All);
                    a panel on every project reads it, as on the dashboard
    api             query client, defaults to metricsV2API (injectable for tests)
    debounceMs      wait after the last change before running, default 400
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import { PANEL_TIME_RANGE_MS, type MetricQueryResponse, type MetricsPanelConfig } from '@logtide/shared';
  import { metricsV2API, type MetricsV2API } from '$lib/api/metrics-v2';
  import MetricSeriesView from '$lib/components/metrics/v2/MetricSeriesView.svelte';
  import { metricNamesOf } from '../panels/metrics-panel';

  interface Props {
    config: MetricsPanelConfig;
    organizationId: string;
    variables?: Record<string, string | null>;
    project?: string | null;
    api?: Pick<MetricsV2API, 'query'>;
    debounceMs?: number;
  }

  let { config, organizationId, variables = {}, project = null, api = metricsV2API, debounceMs = 400 }: Props = $props();

  const projectIds = $derived(
    config.query.projectIds && config.query.projectIds.length > 0 ? config.query.projectIds : project ? [project] : null,
  );

  let response = $state<MetricQueryResponse | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);

  // Only what changes the data reruns the query (title and display do not).
  const runKey = $derived(
    JSON.stringify([organizationId, config.timeRange, { ...config.query, display: null }, projectIds, variables]),
  );
  const hasMetric = $derived(config.query.queries.some((q) => q.metricName !== ''));

  $effect(() => {
    void runKey;
    const ready = hasMetric;
    // Only the query decides when to run: the delay is not a dependency.
    const delay = untrack(() => debounceMs);
    let controller: AbortController | null = null;
    const timer = setTimeout(
      () =>
        untrack(() => {
          if (!ready) {
            response = null;
            error = null;
            loading = false;
            return;
          }
          controller = new AbortController();
          const ctl = controller;
          const to = new Date();
          const from = new Date(to.getTime() - (PANEL_TIME_RANGE_MS[config.timeRange] ?? PANEL_TIME_RANGE_MS['24h']));
          loading = true;
          error = null;
          api
            .query(
              {
                ...config.query,
                projectIds,
                queries: config.query.queries.filter((q) => q.metricName !== ''),
                organizationId,
                from: from.toISOString(),
                to: to.toISOString(),
                variables,
              },
              ctl.signal,
            )
            .then((res) => {
              if (!ctl.signal.aborted) response = res;
            })
            .catch((e) => {
              if (ctl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
              error = e instanceof Error ? e.message : 'Could not run the query';
            })
            .finally(() => {
              if (!ctl.signal.aborted) loading = false;
            });
        }),
      delay,
    );
    return () => {
      clearTimeout(timer);
      controller?.abort();
    };
  });
</script>

<section class="rounded-lg border border-border bg-card" aria-label="Preview" data-testid="metrics-panel-preview">
  <div class="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
    <p class="truncate text-sm font-medium">{config.title || 'Untitled panel'}</p>
    <span class="text-xs text-muted-foreground">Preview{loading ? ', updating' : ''}</span>
  </div>
  <div class="p-3">
    {#if !hasMetric}
      <p class="py-10 text-center text-sm text-muted-foreground">Pick a metric below to see the panel.</p>
    {:else}
      <MetricSeriesView {response} {loading} {error} display={config.query.display} metricNames={metricNamesOf(config)} />
    {/if}
  </div>
</section>
