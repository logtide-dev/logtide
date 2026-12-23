<script lang="ts">
  import { logPipelineAPI, type PipelineStep, type PreviewRow, type PreviewRowsResult } from '$lib/api/log-pipeline';
  import { projectsAPI } from '$lib/api/projects';
  import { SelectField } from '$lib/components/ui/select';
  import Button from '$lib/components/ui/button/button.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import LoadError from './LoadError.svelte';
  import { stepLabel } from './step-label';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    organizationId: string;
    steps: PipelineStep[];
    projectId: string | null;
  }
  let { organizationId, steps, projectId }: Props = $props();

  const uid = $props.id();
  const REASONS = {
    error: 'errors',
    timeout: 'ran out of time',
    overload: 'no capacity, try again',
  } as const;

  let projects = $state<{ id: string; name: string }[]>([]);
  let projectsFailed = $state(false);
  let picked = $state('');
  let limit = $state('20');
  const target = $derived(projectId ?? picked);

  let running = $state(false);
  let error = $state<string | null>(null);
  let run = $state<{ key: string; steps: PipelineStep[]; result: PreviewRowsResult } | null>(null);
  let open = $state<Record<string, boolean>>({});

  const currentKey = $derived(JSON.stringify([organizationId, target, limit, steps]));

  async function loadProjects() {
    projectsFailed = false;
    try {
      const res = await projectsAPI.getProjects(organizationId);
      projects = res.projects.map((p) => ({ id: p.id, name: p.name }));
      // A choice made in another organization does not carry over.
      if (!projects.some((p) => p.id === picked)) picked = '';
    } catch {
      projectsFailed = true;
    }
  }

  $effect(() => {
    if (!projectId && organizationId) loadProjects();
  });

  async function runOnRecent() {
    if (!target) return;
    const key = currentKey;
    const tried = $state.snapshot(steps) as PipelineStep[];
    running = true;
    error = null;
    run = null;
    open = {};
    try {
      const result = await logPipelineAPI.previewRows(organizationId, target, tried, Number(limit));
      run = { key, steps: tried, result };
    } catch (e) {
      error = e instanceof Error ? e.message : 'Preview failed';
    } finally {
      running = false;
    }
  }

  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  function summary(row: PreviewRow): string {
    const added = Object.keys(row.added).length;
    const changed = Object.keys(row.changed).length;
    const parts = [
      added > 0 ? `+${plural(added, 'field')}` : '',
      changed > 0 ? `${changed} changed` : '',
      row.errors.length > 0 ? plural(row.errors.length, 'error') : '',
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : 'no changes';
  }
</script>

<div class="flex flex-wrap items-center gap-2 text-sm">
  {#if !projectId}
    <span aria-hidden="true">Project</span>
    <SelectField
      aria-label="Project"
      class="w-auto min-w-40"
      bind:value={picked}
      options={[{ value: '', label: 'Choose a project' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
    />
  {/if}
  <span aria-hidden="true">Last</span>
  <SelectField
    aria-label="Number of logs"
    class="w-auto"
    bind:value={limit}
    options={['10', '20', '50'].map((n) => ({ value: n, label: n }))}
  />
  <span aria-hidden="true">logs</span>
  <Button onclick={runOnRecent} disabled={running || !target || steps.length === 0} class="gap-2">
    {#if running}
      <Spinner size="sm" />
    {/if}
    Run
  </Button>
  <span class="text-muted-foreground">Reads the newest logs of the last 30 days.</span>
</div>

{#if projectsFailed && !projectId}
  <LoadError message="Could not load projects." onRetry={loadProjects} />
{/if}

{#if error}
  <Notice tone="danger" compact text={error} />
{/if}

<div role="status" class="text-sm text-muted-foreground">
  {#if running}
    Running...
  {:else if run && run.result.rows.length === 0}
    No logs in this project in the last 30 days.
  {:else if run}
    <span class="sr-only">Done, {plural(run.result.rows.length, 'log')} tried.</span>
  {/if}
  {#if run && run.key !== currentKey}
    <p class="text-warning-text">The steps or the choices above changed. Run again to update these results.</p>
  {/if}
</div>

{#if run && run.result.rows.length > 0}
  {@const total = run.result.rows.length}
  <ul aria-label="Rows per step" class="space-y-1 text-sm">
    {#each run.result.steps as step (step.stepIndex)}
      <li class="flex flex-wrap items-center gap-x-3">
        <span class="font-medium">Step {step.stepIndex + 1}</span>
        <span class="min-w-28">{stepLabel(run.steps[step.stepIndex])}</span>
        <span class="tabular-nums text-muted-foreground">{step.matchedRows} of {total} rows</span>
        {#if step.reason || step.matchedRows === 0}
          <span class="inline-flex items-center gap-1 text-warning-text">
            <AlertTriangle class="h-3.5 w-3.5" aria-hidden="true" />
            {step.reason ? REASONS[step.reason] : 'never matches'}
          </span>
        {/if}
      </li>
    {/each}
  </ul>

  <ul aria-label="Logs" class="divide-y rounded-md border">
    {#each run.result.rows as row, i (row.id)}
      {@const expanded = open[row.id] === true}
      <li>
        <button
          type="button"
          class="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          aria-expanded={expanded}
          aria-controls="{uid}-row-{i}"
          onclick={() => (open[row.id] = !expanded)}
        >
          {#if expanded}
            <ChevronDown class="h-4 w-4 shrink-0" aria-hidden="true" />
          {:else}
            <ChevronRight class="h-4 w-4 shrink-0" aria-hidden="true" />
          {/if}
          <span class="min-w-0 flex-1 truncate font-mono text-xs">{row.message}</span>
          <span class="shrink-0 text-xs text-muted-foreground">{summary(row)}</span>
        </button>
        <div id="{uid}-row-{i}" hidden={!expanded} class="space-y-2 px-3 pb-3 pl-9">
          {#if expanded}
            <p class="whitespace-pre-wrap break-all font-mono text-xs text-muted-foreground">{row.message}</p>
            <ul class="space-y-0.5 font-mono text-xs">
              {#each Object.entries(row.added) as [key, value] (key)}
                <li class="break-all">
                  <span aria-hidden="true" class="text-success-text">+</span>
                  <span class="sr-only">Added</span>
                  <span class="font-medium">{key}</span>
                  <span>{JSON.stringify(value)}</span>
                </li>
              {/each}
              {#each Object.entries(row.changed) as [key, change] (key)}
                <li class="break-all">
                  <span aria-hidden="true" class="text-warning-text">~</span>
                  <span class="sr-only">Changed</span>
                  <span class="font-medium">{key}</span>
                  <span class="text-muted-foreground">{JSON.stringify(change.before)}</span>
                  <span aria-hidden="true">→</span>
                  <span class="sr-only">to</span>
                  <span>{JSON.stringify(change.after)}</span>
                </li>
              {/each}
              {#each row.errors as rowError (rowError.stepIndex)}
                <li class="text-destructive-text">Step {rowError.stepIndex + 1}: {rowError.error}</li>
              {/each}
            </ul>
            {#if summary(row) === 'no changes'}
              <p class="text-xs text-muted-foreground">No new or changed fields.</p>
            {/if}
          {/if}
        </div>
      </li>
    {/each}
  </ul>

  <p class="text-xs text-muted-foreground">
    Stored logs have already been through masking and the current pipeline, so a field that is already there can show as
    unchanged, and a masked value cannot be parsed again.
  </p>
{/if}
