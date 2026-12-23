<script lang="ts">
  import { untrack } from 'svelte';
  import { MAX_RULE_SAMPLES, type SigmaRuleSample } from '@logtide/shared';
  import { sigmaTestingAPI } from '$lib/api/sigma-testing';
  import { toastStore } from '$lib/stores/toast';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import Notice from '$lib/components/app/Notice.svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import { sampleOutcome } from './sample-outcome';
  import { trialError } from './trial-error';

  interface Props {
    organizationId: string;
    ruleId: string;
    /** Owners and admins add, change and delete; members read and try. */
    canManage: boolean;
    /** Text of the unsaved edit of the rule, or null. */
    draftYaml?: string | null;
    /** A new value reads the samples again. */
    reloadKey?: string;
    onException?: (sample: SigmaRuleSample) => void;
  }

  let { organizationId, ruleId, canManage, draftYaml = null, reloadKey = '', onException }: Props = $props();

  const uid = $props.id();

  let samples = $state<SigmaRuleSample[]>([]);
  let max = $state(MAX_RULE_SAMPLES);
  let loading = $state(true);
  let loadError = $state('');
  let actionError = $state('');
  let running = $state(false);
  let busyId = $state<string | null>(null);
  /** Outcomes of the unsaved text: nothing of them is stored. */
  let draftOutcomes = $state<SigmaRuleSample[] | null>(null);

  let adding = $state(false);
  let pasted = $state('');
  let name = $state('');
  let shouldMatch = $state(true);
  let saving = $state(false);
  let addError = $state('');

  let toDelete = $state<SigmaRuleSample | null>(null);
  let deleteOpen = $state(false);

  let sequence = 0;

  async function load() {
    const current = ++sequence;
    loadError = '';
    try {
      const res = await sigmaTestingAPI.listSamples(ruleId, organizationId);
      if (current !== sequence) return;
      samples = res.samples;
      max = res.max;
    } catch (e) {
      if (current !== sequence) return;
      loadError = trialError(e, 'Failed to load sample logs');
    } finally {
      if (current === sequence) loading = false;
    }
  }

  // Another rule starts over.
  $effect(() => {
    ruleId;
    organizationId;
    untrack(() => {
      samples = [];
      loading = true;
      adding = false;
      actionError = '';
      draftOutcomes = null;
    });
  });

  $effect(() => {
    ruleId;
    organizationId;
    reloadKey;
    untrack(() => load());
  });

  // What was tried is not the text on screen any more.
  $effect(() => {
    draftYaml;
    untrack(() => (draftOutcomes = null));
  });

  const shown = $derived(
    samples.map((sample) => draftOutcomes?.find((d) => d.id === sample.id) ?? sample),
  );
  const unexpected = $derived(shown.filter((s) => sampleOutcome(s).kind === 'unexpected').length);

  async function run(yaml?: string) {
    if (running) return;
    running = true;
    actionError = '';
    try {
      const res = await sigmaTestingAPI.runSamples(ruleId, organizationId, yaml);
      if (yaml === undefined) {
        samples = res.samples;
        draftOutcomes = null;
      } else if (yaml === draftYaml) {
        draftOutcomes = res.samples;
      }
    } catch (e) {
      actionError = trialError(e, 'Could not try the sample logs');
    } finally {
      running = false;
    }
  }

  async function add() {
    if (saving || !pasted.trim()) return;
    saving = true;
    addError = '';
    try {
      await sigmaTestingAPI.addSample(ruleId, organizationId, {
        log: pasted,
        shouldMatch,
        ...(name.trim() ? { name: name.trim() } : {}),
      });
      pasted = '';
      name = '';
      adding = false;
      toastStore.success('Sample log saved');
      await load();
    } catch (e) {
      addError = trialError(e, 'Could not save the sample log');
    } finally {
      saving = false;
    }
  }

  async function flip(sample: SigmaRuleSample) {
    busyId = sample.id;
    actionError = '';
    try {
      await sigmaTestingAPI.updateSample(ruleId, sample.id, organizationId, { shouldMatch: !sample.shouldMatch });
      draftOutcomes = null;
      await load();
    } catch (e) {
      actionError = trialError(e, 'Could not change the sample log');
    } finally {
      busyId = null;
    }
  }

  async function rename(sample: SigmaRuleSample, next: string) {
    const value = next.trim();
    if (value === (sample.name ?? '')) return;
    actionError = '';
    try {
      await sigmaTestingAPI.updateSample(ruleId, sample.id, organizationId, { name: value || null });
      await load();
    } catch (e) {
      actionError = trialError(e, 'Could not rename the sample log');
    }
  }

  async function remove() {
    if (!toDelete) return;
    try {
      await sigmaTestingAPI.deleteSample(ruleId, toDelete.id, organizationId);
    } catch (e) {
      toastStore.error(trialError(e, 'Could not delete the sample log'));
      throw e;
    }
    toastStore.success('Sample log deleted');
    draftOutcomes = null;
    await load();
  }

  const label = (sample: SigmaRuleSample) => sample.name || sample.log.message || 'Log without a message';

  let logOpen = $state<Record<string, boolean>>({});

  const TONE = {
    expected: 'border-success/40 bg-success/10',
    unexpected: 'border-destructive/50 bg-destructive/10 text-destructive-text',
    error: 'border-warning/50 bg-warning/10',
    not_tried: 'border-border bg-muted',
  };
</script>

<div class="space-y-3">
  <p class="text-sm text-muted-foreground">
    Logs this rule must, or must not, match. They are tried again at every change. An unexpected outcome
    never blocks saving.
  </p>

  {#if loadError}
    <EmptyState variant="error" title="Could not load sample logs" description={loadError}>
      {#snippet actions()}
        <Button variant="outline" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if loading}
    <p class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading sample logs</p>
  {:else}
    <div class="flex flex-wrap items-center gap-2">
      <span class="text-sm tabular-nums">{samples.length} of {max} saved</span>
      {#if samples.length > 0}
        <Button variant="outline" size="sm" class="max-md:h-11" disabled={running} onclick={() => run()}>
          Try on the saved rule
        </Button>
        {#if draftYaml}
          <Button variant="outline" size="sm" class="max-md:h-11" disabled={running} onclick={() => run(draftYaml!)}>
            Try on unsaved edits
          </Button>
        {/if}
      {/if}
      {#if canManage && !adding}
        <Button
          variant="outline"
          size="sm"
          class="max-md:h-11"
          disabled={samples.length >= max}
          onclick={() => {
            adding = true;
            addError = '';
          }}
        >
          Paste a log
        </Button>
      {/if}
      {#if running}<Spinner size="sm" />{/if}
    </div>
    {#if canManage && samples.length >= max}
      <p class="text-sm text-muted-foreground">A rule keeps {max} sample logs at most. Delete one to add another.</p>
    {/if}

    {#if adding}
      <form
        class="space-y-3 rounded-md border border-border p-3"
        onsubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <div class="space-y-1">
          <Label for="{uid}-log">Log, as text or JSON</Label>
          <Textarea id="{uid}-log" rows={4} class="font-mono text-xs" bind:value={pasted} spellcheck={false} />
          <p class="text-xs text-muted-foreground">
            Personal data is masked with your rules before it is saved.
          </p>
        </div>
        <div class="space-y-1">
          <Label for="{uid}-name">Name (optional)</Label>
          <Input id="{uid}-name" maxlength={200} bind:value={name} />
        </div>
        <fieldset class="flex flex-wrap gap-4 text-sm">
          <legend class="mb-1 font-medium">Expected</legend>
          <label class="flex items-center gap-2 max-md:min-h-11">
            <input type="radio" name="{uid}-expected" checked={shouldMatch} onchange={() => (shouldMatch = true)} />
            The rule must match it
          </label>
          <label class="flex items-center gap-2 max-md:min-h-11">
            <input type="radio" name="{uid}-expected" checked={!shouldMatch} onchange={() => (shouldMatch = false)} />
            The rule must not match it
          </label>
        </fieldset>
        {#if addError}<p role="alert" class="text-sm text-destructive-text">{addError}</p>{/if}
        <div class="flex gap-2">
          <Button type="submit" size="sm" disabled={saving || !pasted.trim()}>
            {#if saving}<Spinner size="sm" class="mr-2" />{/if}
            Save sample
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={saving} onclick={() => (adding = false)}>
            Cancel
          </Button>
        </div>
      </form>
    {/if}

    {#if actionError}<p role="alert" class="text-sm text-destructive-text">{actionError}</p>{/if}

    <div aria-live="polite" class="text-sm">
      {#if draftOutcomes}
        <Notice compact text="Outcomes below are for your unsaved edits. Nothing was stored.">
          {#snippet actions()}
            <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => (draftOutcomes = null)}>Show the saved outcomes</Button>
          {/snippet}
        </Notice>
      {/if}
      {#if unexpected > 0}
        <p class="mt-1 text-destructive-text">
          {unexpected} of {shown.length} sample logs {unexpected === 1 ? 'does' : 'do'} not behave as expected.
        </p>
      {/if}
    </div>

    {#if samples.length === 0}
      <p class="rounded-md border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
        No sample logs yet.{canManage ? ' Paste one, or save one from a match.' : ''}
      </p>
    {:else}
      <ul class="divide-y divide-border rounded-md border border-border">
        {#each shown as sample (sample.id)}
          {@const outcome = sampleOutcome(sample)}
          <li class="space-y-2 p-3">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span class="min-w-0 flex-1 break-words text-sm font-medium">{label(sample)}</span>
              <span class="text-xs text-muted-foreground">{sample.shouldMatch ? 'Must match' : 'Must not match'}</span>
              <span class="rounded-full border px-2 py-0.5 text-xs font-medium {TONE[outcome.kind]}">
                {outcome.text}
              </span>
            </div>
            {#if outcome.detail}<p class="break-words text-xs text-muted-foreground">{outcome.detail}</p>{/if}
            <Button
              variant="ghost"
              size="sm"
              class="-ml-2 h-7 px-2 text-xs max-md:h-11"
              aria-expanded={!!logOpen[sample.id]}
              aria-controls="{uid}-log-{sample.id}"
              onclick={() => (logOpen[sample.id] = !logOpen[sample.id])}
            >
              <ChevronRight class="transition-transform motion-reduce:transition-none {logOpen[sample.id] ? 'rotate-90' : ''}" aria-hidden="true" />
              {logOpen[sample.id] ? 'Hide' : 'Show'} the log
            </Button>
            <pre
              id="{uid}-log-{sample.id}"
              hidden={!logOpen[sample.id]}
              class="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/40 p-2 font-mono text-xs">{JSON.stringify(sample.log, null, 2)}</pre>
            {#if canManage}
              <div class="flex flex-wrap items-center gap-2">
                <Input
                  class="h-8 w-48 max-md:h-11 max-md:w-full"
                  aria-label="Name of sample: {label(sample)}"
                  placeholder="Name"
                  maxlength={200}
                  value={sample.name ?? ''}
                  onchange={(e) => rename(sample, e.currentTarget.value)}
                />
                <Button
                  variant="outline"
                  size="sm"
                  class="max-md:h-11"
                  disabled={busyId === sample.id}
                  aria-label="Expect {sample.shouldMatch ? 'no match' : 'a match'} from sample: {label(sample)}"
                  onclick={() => flip(sample)}
                >
                  {sample.shouldMatch ? 'Expect no match' : 'Expect a match'}
                </Button>
                {#if onException}
                  <Button
                    variant="outline"
                    size="sm"
                    class="max-md:h-11"
                    aria-label="Make an exception from sample: {label(sample)}"
                    onclick={() => onException(sample)}
                  >
                    Make exception
                  </Button>
                {/if}
                <Button
                  variant="ghost"
                  size="sm"
                  class="max-md:h-11"
                  aria-label="Delete sample: {label(sample)}"
                  onclick={() => {
                    toDelete = sample;
                    deleteOpen = true;
                  }}
                >
                  Delete
                </Button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete sample log"
  description="This rule will no longer be tried on it. This cannot be undone."
  confirmLabel="Delete sample"
  onConfirm={remove}
/>
