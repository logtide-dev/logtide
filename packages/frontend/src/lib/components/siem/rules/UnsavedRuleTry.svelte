<script lang="ts">
  import { untrack } from 'svelte';
  import { sigmaTestingAPI, type SampleTryOutcome } from '$lib/api/sigma-testing';
  import { Button } from '$lib/components/ui/button';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import Spinner from '$lib/components/Spinner.svelte';
  import RulePreviewPanel from './RulePreviewPanel.svelte';
  import { trialError } from './trial-error';

  /** A rule that is not saved yet, on history and on a pasted log. Nothing is stored. */
  let { organizationId, yaml }: { organizationId: string; yaml: string } = $props();

  const uid = $props.id();

  let pasted = $state('');
  let trying = $state(false);
  let outcome = $state<SampleTryOutcome | null>(null);
  let error = $state('');

  $effect(() => {
    yaml;
    pasted;
    untrack(() => {
      outcome = null;
      error = '';
    });
  });

  async function tryLog() {
    if (trying || !pasted.trim()) return;
    trying = true;
    error = '';
    const asked = { yaml, pasted };
    try {
      const res = await sigmaTestingAPI.trySamples(organizationId, yaml, [{ log: pasted }]);
      if (asked.yaml === yaml && asked.pasted === pasted) outcome = res.results[0];
    } catch (e) {
      error = trialError(e, 'Could not try the log');
    } finally {
      trying = false;
    }
  }

  const said = $derived.by(() => {
    if (!outcome) return '';
    if (outcome.matched === true) return 'The rule matches this log.';
    if (outcome.matched === false) return 'The rule does not match this log.';
    return `The rule could not be evaluated on this log. ${outcome.error ?? ''}`;
  });
</script>

<section aria-labelledby="{uid}-title" class="space-y-3 rounded-md border border-border p-3">
  <h3 id="{uid}-title" class="text-sm font-semibold">Try it before importing</h3>
  <RulePreviewPanel {organizationId} {yaml} />
  <div class="space-y-2">
    <Label for="{uid}-log">Or try it on one log, as text or JSON</Label>
    <Textarea id="{uid}-log" rows={3} class="font-mono text-xs" bind:value={pasted} spellcheck={false} />
    <Button variant="outline" size="sm" class="max-md:h-11" disabled={trying || !pasted.trim()} onclick={tryLog}>
      {#if trying}<Spinner size="sm" class="mr-2" />{/if}
      Try on this log
    </Button>
    <p class="text-sm" aria-live="polite">{said}</p>
    {#if error}<p role="alert" class="text-sm text-destructive-text">{error}</p>{/if}
  </div>
</section>
