<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { SigmaPreviewSample } from '@logtide/shared';
  import { sigmaTestingAPI } from '$lib/api/sigma-testing';
  import { toastStore } from '$lib/stores/toast';
  import { Button } from '$lib/components/ui/button';
  import AddExceptionDialog from '$lib/components/siem/shared/AddExceptionDialog.svelte';
  import RulePreviewPanel from './RulePreviewPanel.svelte';
  import RuleSamplesPanel from './RuleSamplesPanel.svelte';
  import { prefillFromMatch, prefillFromSample, type ExceptionPrefill } from './exception-prefill';
  import { trialError } from './trial-error';

  interface Props {
    organizationId: string;
    ruleId: string;
    ruleTitle: string;
    canManage: boolean;
    /** Text of the unsaved edit of the rule, or null. */
    draftYaml?: string | null;
    /** A new value reads the sample logs again: the rule changed. */
    version?: string;
    onExceptionAdded?: () => void;
  }

  let { organizationId, ruleId, ruleTitle, canManage, draftYaml = null, version = '', onExceptionAdded }: Props =
    $props();

  let added = $state(0);
  let exceptionOpen = $state(false);
  let prefill = $state<ExceptionPrefill | undefined>(undefined);

  /** Keeps a log LogTide already has, stored masked, as a sample of the rule. */
  export async function saveSample(logId: string, projectId: string, shouldMatch: boolean) {
    try {
      await sigmaTestingAPI.addSample(ruleId, organizationId, { logId, projectId, shouldMatch });
      toastStore.success(`Saved as a sample the rule must ${shouldMatch ? '' : 'not '}match`);
      added++;
    } catch (e) {
      toastStore.error(trialError(e, 'Could not save the sample log'));
    }
  }

  function makeException(next: ExceptionPrefill) {
    prefill = next;
    exceptionOpen = true;
  }
</script>

{#snippet matchActions(match: SigmaPreviewSample)}
  {#if canManage}
    <div class="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => saveSample(match.id, match.projectId, true)}>
        Sample: must match
      </Button>
      <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => saveSample(match.id, match.projectId, false)}>
        Sample: must not match
      </Button>
      <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => makeException(prefillFromMatch(match))}>
        Make exception
      </Button>
    </div>
  {/if}
{/snippet}

<div class="space-y-6">
  <div class="space-y-3">
    <h3 class="text-base font-semibold">Preview on history</h3>
    <p class="text-sm text-muted-foreground">
      Run this rule against recent logs to see what it would have matched.
      {#if draftYaml}Unsaved YAML edits are used for the preview.{/if}
    </p>
    <RulePreviewPanel {organizationId} {ruleId} getDraftYaml={() => draftYaml} actions={matchActions as unknown as Snippet<[SigmaPreviewSample]>} />
  </div>

  <div class="space-y-3">
    <h3 class="text-base font-semibold">Sample logs</h3>
    <RuleSamplesPanel
      {organizationId}
      {ruleId}
      {canManage}
      {draftYaml}
      reloadKey="{version}:{added}"
      onException={canManage ? (sample) => makeException(prefillFromSample(sample.log)) : undefined}
    />
  </div>
</div>

{#if canManage}
  <AddExceptionDialog
    bind:open={exceptionOpen}
    {organizationId}
    {ruleId}
    {ruleTitle}
    {prefill}
    onCreated={() => {
      // An exception changes how the samples come out.
      added++;
      onExceptionAdded?.();
    }}
  />
{/if}
