<!-- The state of a rule in words, and behind it everything there is to know about it. -->
<script lang="ts">
  import type { SigmaRuleListItem } from '@logtide/shared';
  import * as Popover from '$lib/components/ui/popover';
  import { formatDateTime } from '$lib/utils/datetime';
  import ReadinessDetails from './ReadinessDetails.svelte';
  import { ignoresCount, IGNORES_COUNT_TEXT, readinessView } from './readiness';
  import { RULE_STATE_OPTIONS } from './rule-states';
  import { isQuiet, ruleStatus, type RuleStatusTone } from './rule-status';

  interface Props {
    rule: SigmaRuleListItem;
  }

  let { rule }: Props = $props();

  const status = $derived(ruleStatus(rule));
  const state = $derived(RULE_STATE_OPTIONS.find((o) => o.value === rule.state));

  const DOT: Record<RuleStatusTone, string> = {
    good: 'bg-success',
    test: 'border-2 border-primary',
    warning: 'bg-warning',
    bad: 'bg-destructive',
    idle: 'bg-muted-foreground',
  };
</script>

<Popover.Root>
  <Popover.Trigger
    class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border px-2 py-0.5 text-left text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-9 max-md:px-3"
    aria-label="{status.label}: details for {rule.title}"
  >
    <span class="size-2 shrink-0 rounded-full {DOT[status.tone]}" aria-hidden="true"></span>
    {status.label}
  </Popover.Trigger>
  <Popover.Content class="w-80 max-w-[calc(100vw-2rem)] space-y-3 text-sm" align="start">
    {#if state}<p><span class="font-medium">{state.label}.</span> {state.hint}.</p>{/if}
    {#if isQuiet(rule)}
      <p>Quiet until {formatDateTime(rule.quietUntil!)}: matches are recorded, but open no incident and notify nobody.</p>
    {/if}
    {#if rule.evaluationErrors > 0}
      <p>
        Not evaluated on {rule.evaluationErrors.toLocaleString('en-US')} {rule.evaluationErrors === 1 ? 'log' : 'logs'}: it may
        have missed detections. Open the rule to see why.
      </p>
    {/if}
    {#if ignoresCount(rule)}
      <p>{IGNORES_COUNT_TEXT.what}</p>
      <p><span class="font-medium">What you can do:</span> {IGNORES_COUNT_TEXT.fix}</p>
    {/if}
    <div class="space-y-1 border-t pt-3">
      <p class="font-medium">Can it match your logs: {readinessView(rule).label}</p>
      <ReadinessDetails {rule} />
      <p class="text-xs text-muted-foreground">Rules are compared with your logs of the last 7 days, once a day.</p>
    </div>
  </Popover.Content>
</Popover.Root>
