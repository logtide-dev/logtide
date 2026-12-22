<script lang="ts">
  import { untrack } from 'svelte';
  import type { SigmaRuleTestSummary } from '@logtide/shared';
  import { sigmaTestingAPI } from '$lib/api/sigma-testing';
  import { Button } from '$lib/components/ui/button';
  import Spinner from '$lib/components/Spinner.svelte';
  import TestFigures from './TestFigures.svelte';
  import { trialError } from './trial-error';

  interface Props {
    organizationId: string;
    ruleId: string;
    canManage: boolean;
    /** A new value reads the figures again. */
    version?: unknown;
    onPromote: () => void;
  }

  let { organizationId, ruleId, canManage, version, onPromote }: Props = $props();

  let summary = $state<SigmaRuleTestSummary | null>(null);
  let error = $state('');

  let sequence = 0;

  async function load() {
    const current = ++sequence;
    error = '';
    try {
      const res = await sigmaTestingAPI.testSummary(ruleId, organizationId);
      if (current === sequence) summary = res.summary;
    } catch (e) {
      if (current !== sequence) return;
      summary = null;
      error = trialError(e, 'Failed to load what the rule did in test');
    }
  }

  $effect(() => {
    ruleId;
    organizationId;
    untrack(() => (summary = null));
  });

  $effect(() => {
    ruleId;
    organizationId;
    version;
    untrack(() => load());
  });
</script>

<div class="space-y-3">
  <p class="text-sm text-muted-foreground">
    In test the rule runs and records what it finds, but opens no incident and notifies nobody. It goes to
    production only when somebody moves it there.
  </p>
  {#if error}
    <p role="alert" class="text-sm text-destructive-text">{error}</p>
    <Button variant="outline" size="sm" onclick={load}>Retry</Button>
  {:else if !summary}
    <p class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading figures</p>
  {:else}
    <TestFigures {summary} />
  {/if}
  {#if canManage}
    <Button variant="outline" class="max-md:h-11" onclick={onPromote}>Move to production</Button>
  {/if}
</div>
