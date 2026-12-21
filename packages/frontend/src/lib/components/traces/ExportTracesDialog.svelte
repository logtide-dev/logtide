<script lang="ts">
  import { tracesAPI, type TraceFilters, type TraceRecord } from '$lib/api/traces';
  import ExportDialog from '$lib/components/app/ExportDialog.svelte';

  interface Props {
    open: boolean;
    total: number;
    /** The query of the list as it was when the dialog opened; its paging is ignored. */
    query: TraceFilters & { from: string; to: string };
    /** The projects in scope, by id: the dialog lists their names and the Project column follows each trace. */
    projects: { id: string; name: string }[];
    /** The active filters in words. */
    filters: string[];
  }

  let { open = $bindable(), total, query, projects, filters }: Props = $props();

  const nameOf = (id: string | undefined) => projects.find((p) => p.id === id)?.name ?? id ?? (projects.length === 1 ? projects[0].name : '');

  /** The API pages by offset, 200 at a time: past this the later pages get slow. */
  const MAX_EXPORT_TRACES = 10_000;
  const BATCH_SIZE = 200;

  const order = $derived(
    query.sortBy === 'duration'
      ? query.sortOrder === 'asc' ? 'Fastest first' : 'Slowest first'
      : query.sortOrder === 'asc' ? 'Oldest first' : 'Newest first',
  );

  const csv = $derived({
    headers: ['Time', 'Project', 'Service', 'Operation', 'Duration (ms)', 'Spans', 'Status', 'Trace ID'],
    row: (t: TraceRecord) => [
      t.start_time,
      nameOf(t.project_id),
      t.root_service_name || t.service_name,
      t.root_operation_name ?? '',
      String(t.duration_ms),
      String(t.span_count),
      t.error ? 'error' : 'ok',
      t.trace_id,
    ],
  });

  async function load(limit: number, onProgress: (loaded: number) => void): Promise<TraceRecord[]> {
    // By id: a trace that arrives between two pages moves the rest down and would come twice.
    const all = new Map<string, TraceRecord>();
    for (let offset = 0; all.size < limit; offset += BATCH_SIZE) {
      const { traces } = await tracesAPI.getTraces({ ...query, limit: BATCH_SIZE, offset });
      for (const t of traces) if (all.size < limit) all.set(t.trace_id, t);
      onProgress(all.size);
      if (traces.length < BATCH_SIZE) break;
    }
    return [...all.values()];
  }
</script>

<ExportDialog
  bind:open
  noun={{ one: 'trace', many: 'traces' }}
  {total}
  max={MAX_EXPORT_TRACES}
  range={query}
  projects={projects.map((p) => p.name)}
  {filters}
  {order}
  {load}
  {csv}
/>
