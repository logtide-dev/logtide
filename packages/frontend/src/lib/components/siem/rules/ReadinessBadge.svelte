<script lang="ts">
  import type { SigmaRuleListItem } from '@logtide/shared';
  import * as Popover from '$lib/components/ui/popover';
  import ReadinessDetails from './ReadinessDetails.svelte';
  import { readinessView, type ReadinessKey } from './readiness';

  interface Props {
    rule: Pick<SigmaRuleListItem, 'title' | 'readiness' | 'supported' | 'supportProblems' | 'logsource'>;
  }

  let { rule }: Props = $props();

  const view = $derived(readinessView(rule));

  const DOT: Record<ReadinessKey, string> = {
    can_match: 'bg-success',
    missing_fields: 'bg-warning',
    unknown: 'border border-muted-foreground',
    no_logs: 'bg-muted-foreground',
    not_supported: 'bg-destructive',
    unchecked: 'border border-muted-foreground',
  };
</script>

<Popover.Root>
  <Popover.Trigger
    class="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2 py-0.5 text-xs font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-9 max-md:px-3"
    aria-label="{view.label}: details for {rule.title}"
  >
    <span class="size-1.5 rounded-full {DOT[view.key]}" aria-hidden="true"></span>
    {view.label}
  </Popover.Trigger>
  <Popover.Content class="w-80 max-w-[calc(100vw-2rem)]" align="start">
    <ReadinessDetails {rule} />
  </Popover.Content>
</Popover.Root>
