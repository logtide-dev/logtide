<script lang="ts">
  import type { SigmaRuleListItem, SigmaRuleState } from '@logtide/shared';
  import { SelectField } from '$lib/components/ui/select';
  import { cannotRun } from './readiness';
  import { statesFor } from './rule-states';

  interface Props {
    rule: Pick<SigmaRuleListItem, 'title' | 'state' | 'supported'>;
    disabled?: boolean;
    onChange: (state: SigmaRuleState) => void;
  }

  let { rule, disabled = false, onChange }: Props = $props();
</script>

<SelectField
  size="sm"
  class="w-auto min-w-28 max-md:h-11"
  aria-label={cannotRun(rule) ? `State of ${rule.title} (not supported, cannot run)` : `State of ${rule.title}`}
  value={rule.state}
  {disabled}
  options={statesFor(rule).map(({ value, label }) => ({ value, label }))}
  onValueChange={(v) => onChange(v as SigmaRuleState)}
/>
<!-- Why Test and Production are not in the list. -->
{#if cannotRun(rule)}
  <span class="block text-xs text-muted-foreground">Cannot run: Draft or Off only</span>
{/if}
