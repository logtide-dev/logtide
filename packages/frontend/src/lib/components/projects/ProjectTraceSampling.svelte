<script lang="ts">
  import { projectsAPI, type TraceSampling } from '$lib/api/projects';
  import { toastStore } from '$lib/stores/toast';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import ReadOnlyNotice from '$lib/components/settings/ReadOnlyNotice.svelte';
  import { expectedDailySpans, parseRate, rateError } from './sampling-estimate';

  interface Props {
    projectId: string;
    /** Org owner/admin. Members see the value read-only. */
    canManage: boolean;
  }

  let { projectId, canManage }: Props = $props();

  const n = (v: number) => v.toLocaleString('en-US');

  let sampling = $state<TraceSampling | null>(null);
  let text = $state('100');
  let loading = $state(true);
  let loadError = $state('');
  let saving = $state(false);
  let saveError = $state('');
  let confirmOpen = $state(false);

  async function load() {
    loading = true;
    loadError = '';
    try {
      const loaded = await projectsAPI.getTraceSampling(projectId);
      sampling = loaded;
      text = String(loaded.rate);
    } catch (e) {
      loadError = e instanceof Error ? e.message : 'Failed to load the sampling setting';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    void projectId;
    void load();
  });

  const parsed = $derived(parseRate(text));
  const inlineError = $derived(parsed === null ? rateError(text) : null);
  const changed = $derived(parsed !== null && sampling !== null && parsed !== sampling.rate);
  const canSave = $derived(canManage && !saving && changed);

  const received = $derived(sampling ? sampling.storedSpans7d + sampling.sampledOutSpans7d : 0);
  // The rate the sentence talks about: the one being typed while it is valid, the saved one otherwise.
  const shownRate = $derived(parsed ?? sampling?.rate ?? 100);
  const daily = $derived(sampling ? expectedDailySpans(sampling.storedSpans7d, sampling.sampledOutSpans7d, shownRate) : 0);
  const expected = $derived.by(() => {
    if (received <= 0) return 'No spans were received in the last 7 days, so there is no expected volume yet.';
    const stored =
      daily > 0 ? `about ${n(daily)} spans a day are stored` : 'fewer than 1 span a day is stored';
    return `At ${shownRate} percent ${stored} (${n(received)} received in 7 days).`;
  });

  function requestSave() {
    if (!canSave || parsed === null || sampling === null) return;
    if (parsed < sampling.rate) confirmOpen = true;
    else void save();
  }

  async function save() {
    if (parsed === null) return;
    saving = true;
    saveError = '';
    try {
      const saved = await projectsAPI.setTraceSampling(projectId, parsed);
      sampling = saved;
      text = String(saved.rate);
      toastStore.success('Sampling rate saved');
    } catch (e) {
      // The typed value stays, so it can be fixed or tried again.
      saveError = e instanceof Error ? e.message : 'Failed to save the sampling rate';
      toastStore.error(saveError);
    } finally {
      saving = false;
    }
  }

  const shownError = $derived(inlineError ?? (saveError || null));
</script>

{#if loading && !sampling}
  <div class="flex items-center gap-2 py-2 text-sm text-muted-foreground">
    <Spinner size="sm" /> Loading the sampling setting...
  </div>
{:else if loadError && !sampling}
  <div class="flex flex-wrap items-center gap-3">
    <p class="text-sm text-destructive-text" role="alert">{loadError}</p>
    <Button variant="outline" size="sm" onclick={() => void load()}>Retry</Button>
  </div>
{:else}
  <div class="space-y-4" data-testid="project-trace-sampling">
    <div class="space-y-2 text-sm text-muted-foreground">
      <p>
        Keep only a share of the traces this project receives. Whole traces are kept or dropped when they arrive,
        so a kept trace is always complete.
      </p>
      <p>
        Dropped traces cannot be recovered. Errors are not kept specially: an error trace is dropped like any other.
        To keep every error, sample in the OpenTelemetry Collector with a tail sampling policy and leave this at 100.
      </p>
      <p>
        Counts in Analyze and Operations are estimated from the traces that were kept and marked as estimated.
        Percentiles come from stored spans. Counts on traces and dashboards read from hourly rollups are not scaled.
      </p>
    </div>

    {#if !canManage}
      <ReadOnlyNotice what="the sampling rate" />
    {/if}

    <div class="flex flex-col gap-3 sm:flex-row sm:items-end" data-testid="sampling-form">
      <div class="min-w-0 space-y-1.5">
        <Label for="trace-sample-rate">Keep this share of traces (percent)</Label>
        <div class="flex items-center gap-2">
          <Input
            id="trace-sample-rate"
            type="text"
            inputmode="decimal"
            autocomplete="off"
            class="w-full sm:w-32"
            bind:value={text}
            disabled={!canManage || saving}
            aria-invalid={shownError ? 'true' : undefined}
            aria-describedby={shownError ? 'trace-sample-rate-error' : undefined}
            oninput={() => (saveError = '')}
          />
          <span class="text-sm text-muted-foreground" aria-hidden="true">%</span>
        </div>
      </div>
      {#if canManage}
        <Button disabled={!canSave} onclick={requestSave}>
          {#if saving}<Spinner size="sm" />{/if}
          Save
        </Button>
      {/if}
    </div>

    {#if shownError}
      <p id="trace-sample-rate-error" class="text-sm text-destructive-text" role="alert" data-testid="sampling-error">
        {shownError}
      </p>
    {/if}

    <div class="space-y-1 text-sm">
      {#if sampling?.meteringEnabled !== false}
        <p data-testid="sampling-expected">{expected}</p>
      {/if}
      <p class="text-muted-foreground" data-testid="sampling-sampled-out">
        Sampled out in the last 24 hours: {n(sampling?.sampledOutSpans24h ?? 0)} spans
      </p>
    </div>
  </div>

  <ConfirmDialog
    bind:open={confirmOpen}
    title="Lower the sampling rate?"
    description="From {sampling?.rate ?? 100} to {parsed ?? ''} percent. Traces dropped from now on cannot be recovered."
    confirmLabel="Lower the rate"
    destructive={false}
    onConfirm={save}
  />
{/if}
