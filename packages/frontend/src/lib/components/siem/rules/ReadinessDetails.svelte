<script lang="ts">
  import type { SigmaRuleListItem } from '@logtide/shared';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { readinessView } from './readiness';

  interface Props {
    rule: Pick<SigmaRuleListItem, 'readiness' | 'supported' | 'supportProblems' | 'logsource'>;
  }

  let { rule }: Props = $props();

  const view = $derived(readinessView(rule));
  const readiness = $derived(rule.readiness);
</script>

<div class="space-y-2 text-sm">
  <p>{view.what}</p>
  {#if view.missing.length > 0}
    <div>
      <p class="font-medium">Missing fields</p>
      <ul class="mt-1 flex flex-wrap gap-1">
        {#each view.missing as field (field)}
          <li class="break-all rounded-md border border-border bg-muted px-2 py-0.5 font-mono text-xs">{field}</li>
        {/each}
      </ul>
    </div>
  {/if}
  {#if view.problems.length > 0}
    <ul class="list-disc space-y-1 pl-5">
      {#each view.problems as problem, i (i)}
        <li class="break-words">{problem}</li>
      {/each}
    </ul>
  {/if}
  {#if view.fix}
    <p><span class="font-medium">How to fix it:</span> {view.fix}</p>
  {/if}
  {#if view.link}
    <p>
      <a href={view.link.href} class="underline underline-offset-2 hover:text-foreground">{view.link.label}</a>
    </p>
  {/if}
  {#if readiness && view.key !== 'not_supported'}
    <p class="text-xs text-muted-foreground">
      {#if readiness.totalProjects > 1}
        In {readiness.projects.toLocaleString('en-US')} of {readiness.totalProjects.toLocaleString('en-US')} projects.
      {/if}
      Checked <Timestamp value={readiness.checkedAt} relative />.
    </p>
  {/if}
</div>
