<script lang="ts">
  import { untrack } from 'svelte';
  import type { SigmaRuleTestSummary } from '@logtide/shared';
  import { sigmaTestingAPI } from '$lib/api/sigma-testing';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import { Button } from '$lib/components/ui/button';
  import TestFigures from './TestFigures.svelte';
  import { trialError } from './trial-error';
  import Notice from '$lib/components/app/Notice.svelte';

  /** What the server takes in one request. */
  const MAX_SUMMARIES = 200;

  interface Props {
    open: boolean;
    organizationId: string;
    /** The rules in test among the ones to promote. */
    ids: string[];
    /** How many of the others were not in test. */
    others?: number;
    /** How many of the rules to promote find nothing in the logs that arrive now. */
    cannotMatch?: number;
    /** Why, when there is only one. */
    cannotMatchReason?: string | null;
    onConfirm: () => Promise<void>;
    /** Closed without promoting. */
    onCancel?: () => void;
  }

  let {
    open = $bindable(false),
    organizationId,
    ids,
    others = 0,
    cannotMatch = 0,
    cannotMatchReason = null,
    onConfirm,
    onCancel,
  }: Props = $props();

  let summaries = $state<SigmaRuleTestSummary[] | null>(null);
  let error = $state('');

  let sequence = 0;
  let wasOpen = false;
  let confirmed = false;

  async function load() {
    const current = ++sequence;
    summaries = null;
    error = '';
    if (ids.length === 0) {
      summaries = [];
      return;
    }
    try {
      const res = await sigmaTestingAPI.testSummaries(organizationId, ids.slice(0, MAX_SUMMARIES));
      if (current === sequence) summaries = res.summaries;
    } catch (e) {
      if (current === sequence) error = trialError(e, 'Failed to load what the rules did in test');
    }
  }

  $effect(() => {
    const now = open;
    untrack(() => {
      if (now && !wasOpen) {
        confirmed = false;
        load();
      } else if (!now && wasOpen && !confirmed) {
        onCancel?.();
      }
      wasOpen = now;
    });
  });

  const total = $derived(ids.length + others);
  const silent = $derived(summaries?.filter((s) => s.detections === 0).length ?? 0);
  const n = (value: number) => value.toLocaleString('en-US');
</script>

<ConfirmDialog
  bind:open
  title={total === 1 ? 'Move the rule to production' : `Move ${n(total)} rules to production`}
  description={ids.length > 0
    ? 'In production a match opens incidents and notifies. This is what happened in test.'
    : 'In production a match opens incidents and notifies.'}
  confirmLabel="Move to production"
  destructive={false}
  confirmDisabled={!summaries && !error}
  onConfirm={async () => {
    await onConfirm();
    confirmed = true;
  }}
>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div tabindex="0" role="region" aria-label="Before you move" class="max-h-[50vh] space-y-3 overflow-y-auto text-sm">
    {#if cannotMatch > 0}
      <Notice tone="warning" compact>
        {#if total === 1}
          It cannot match your logs as they are now. {cannotMatchReason} It can still be moved, and will find
          nothing until that changes.
        {:else}
          {n(cannotMatch)} of these rules cannot match your logs as they are now. They can still be moved, and
          will find nothing until that changes.
        {/if}
      </Notice>
    {/if}
    {#if error}
      <p role="alert" class="text-destructive-text">The figures could not be loaded: {error}</p>
      <Button variant="outline" size="sm" onclick={load}>Retry</Button>
    {:else if !summaries}
      <p class="flex items-center gap-2 text-muted-foreground"><Spinner size="sm" /> Loading figures</p>
    {:else}
      {#if total > 1 && silent > 0}
        <p class="font-medium">{n(silent)} of {n(summaries.length)} rules in test had no match.</p>
      {/if}
      {#each summaries as summary (summary.ruleId)}
        <div class="space-y-2 rounded-md border border-border p-3">
          <h3 class="break-words font-medium">{summary.title}</h3>
          <TestFigures {summary} />
        </div>
      {/each}
      {#if ids.length > MAX_SUMMARIES}
        <p>Figures are shown for the first {MAX_SUMMARIES} of {n(ids.length)} rules in test.</p>
      {/if}
    {/if}
    {#if others > 0 && total > 1}
      <p>{n(others)} {others === 1 ? 'rule was' : 'rules were'} not in test, so there is nothing to show for {others === 1 ? 'it' : 'them'}.</p>
    {/if}
  </div>
</ConfirmDialog>
