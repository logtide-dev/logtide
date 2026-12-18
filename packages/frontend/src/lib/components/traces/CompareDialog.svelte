<script lang="ts">
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import { tracesAPI, type TraceRecord } from '$lib/api/traces';
  import { createLatest } from '$lib/utils/latest';
  import { formatDuration } from './format';

  const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
  const MAX_CANDIDATES = 8;

  interface Props {
    open: boolean;
    projectId: string;
    /** The trace on screen: its root service and operation pick the candidates. */
    trace: TraceRecord;
    onClose: () => void;
    /** Called with the id to compare the trace with; it may be the trace's own id. */
    onCompare: (otherId: string) => void;
  }

  let { open, projectId, trace, onClose, onCompare }: Props = $props();

  const guard = createLatest();
  let candidates = $state<TraceRecord[]>([]);
  let loading = $state(false);
  let failed = $state(false);
  let pasted = $state('');

  const rootService = $derived(trace.root_service_name ?? trace.service_name);
  const rootOperation = $derived(trace.root_operation_name);

  async function load() {
    const current = guard.begin();
    candidates = [];
    failed = false;
    if (!rootOperation) {
      loading = false;
      return;
    }
    loading = true;
    try {
      const to = new Date();
      const response = await tracesAPI.getTraces({
        projectId,
        rootService: [rootService],
        operationExact: rootOperation,
        from: new Date(to.getTime() - RECENT_WINDOW_MS).toISOString(),
        to: to.toISOString(),
        sortBy: 'start_time',
        sortOrder: 'desc',
        limit: MAX_CANDIDATES + 1,
      });
      if (!current()) return;
      candidates = response.traces.filter((t) => t.trace_id !== trace.trace_id).slice(0, MAX_CANDIDATES);
    } catch {
      if (current()) failed = true;
    } finally {
      if (current()) loading = false;
    }
  }

  // One load each time the dialog opens, for the trace it was opened on.
  $effect(() => {
    if (!open) return;
    void trace.trace_id;
    pasted = '';
    void load();
  });

  function submit() {
    const id = pasted.trim();
    if (id) onCompare(id);
  }
</script>

<Dialog.Root {open} onOpenChange={(next) => !next && onClose()}>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>Compare with another trace</Dialog.Title>
      <Dialog.Description>
        Pick a recent trace of the same operation, or paste a trace id.
      </Dialog.Description>
    </Dialog.Header>

    <div class="space-y-3">
      <form
        class="flex items-center gap-2"
        onsubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Input
          type="text"
          class="h-9 flex-1 font-mono text-xs"
          placeholder="Trace id"
          aria-label="Trace id"
          bind:value={pasted}
        />
        <Button type="submit" size="sm">Compare</Button>
      </form>

      <section aria-label="Recent traces" class="space-y-1">
        <h3 class="text-xs font-medium text-muted-foreground">Recent traces of this operation</h3>
        {#if loading}
          <div class="space-y-1" aria-busy="true">
            {#each [0, 1, 2] as i (i)}
              <div class="h-8 animate-pulse rounded-md bg-muted/60"></div>
            {/each}
          </div>
        {:else if failed}
          <p class="text-xs text-muted-foreground" role="status">
            Could not load recent traces. You can still paste a trace id.
          </p>
        {:else if candidates.length === 0}
          <p class="text-xs text-muted-foreground">
            No other recent traces for this operation. Paste a trace id instead.
          </p>
        {:else}
          <ul class="divide-y rounded-md border">
            {#each candidates as t (t.trace_id)}
              <li data-compare-candidate data-trace-id={t.trace_id}>
                <button
                  type="button"
                  class="flex w-full items-center gap-3 px-3 py-1.5 text-left text-sm hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onclick={() => onCompare(t.trace_id)}
                >
                  <span class="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                    <Timestamp value={t.start_time} precision="ms" />
                  </span>
                  <span class="w-16 text-right font-mono text-xs tabular-nums">{formatDuration(t.duration_ms)}</span>
                  <SeverityBadge kind="state" value={t.error ? 'failed' : 'ok'} />
                </button>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </div>
  </Dialog.Content>
</Dialog.Root>
