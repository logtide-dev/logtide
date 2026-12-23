<!-- What is wrong with a rule, or waits for somebody. Nothing at all for a healthy one. -->
<script lang="ts">
  import type { SigmaRuleDetail } from '@logtide/shared';
  import Notice from '$lib/components/app/Notice.svelte';
  import { Button } from '$lib/components/ui/button';
  import { formatDateTime } from '$lib/utils/datetime';
  import UnsupportedNotice from './UnsupportedNotice.svelte';
  import { cannotRun, ignoresCount, IGNORES_COUNT_TEXT, readinessProblem, readinessView } from './readiness';

  let { rule }: { rule: SigmaRuleDetail } = $props();

  const quiet = $derived(!!rule.quietUntil && new Date(rule.quietUntil).getTime() > Date.now());
  const readiness = $derived(readinessView(rule));
</script>

<div class="mb-4 space-y-3 empty:hidden">
  {#if cannotRun(rule)}
    <UnsupportedNotice problems={rule.supportProblems} consequence="It cannot be moved to Test or Production." />
  {:else if readinessProblem(rule)}
    <Notice compact tone="warning" title="It finds nothing in your logs now" text="{readiness.what} {readiness.fix}">
      {#if readiness.missing.length > 0}
        <p>Missing: <span class="break-all font-mono text-xs">{readiness.missing.join(', ')}</span></p>
      {/if}
      {#snippet actions()}
        {#if readiness.link}
          <Button size="sm" variant="outline" class="max-md:h-11" href={readiness.link.href}>{readiness.link.label}</Button>
        {/if}
      {/snippet}
    </Notice>
  {/if}

  {#if rule.evaluationErrors > 0}
    <Notice compact tone="warning">
      <p>
        This rule could not be evaluated on {rule.evaluationErrors.toLocaleString('en-US')}
        {rule.evaluationErrors === 1 ? 'log' : 'logs'} since it was last changed, so it may have missed detections.
        {rule.lastEvaluationError}
        {#if rule.lastEvaluationErrorAt}(last on {formatDateTime(rule.lastEvaluationErrorAt)}){/if}
      </p>
    </Notice>
  {/if}

  {#if ignoresCount(rule)}
    <Notice compact tone="warning" title="Ignores the count" text="{IGNORES_COUNT_TEXT.what} {IGNORES_COUNT_TEXT.fix}" />
  {/if}

  {#if rule.sourceRemovedAt}
    <Notice compact tone="warning">
      <p>
        The source of this rule no longer has it, since {formatDateTime(rule.sourceRemovedAt)}. It is kept here, with its
        history, and was turned off.
      </p>
    </Notice>
  {/if}

  {#if quiet}
    <Notice compact title="Quiet until {formatDateTime(rule.quietUntil!)}">
      <p>
        Matches are recorded, but open no incident and notify nobody. An update changed the way this rule is read, so you
        get time to look at what it finds.
      </p>
    </Notice>
  {/if}
</div>
