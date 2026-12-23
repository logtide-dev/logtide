<script lang="ts">
  import type { SigmaSupportProblem } from '@logtide/shared';
  import { asksForCount } from './unsupported';
  import Notice from '$lib/components/app/Notice.svelte';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    /** What LogTide does with the rule, in one sentence. */
    consequence: string;
    problems: SigmaSupportProblem[];
    /** False where the problems are already listed on the page. */
    list?: boolean;
  }

  let { consequence, problems, list = true }: Props = $props();
</script>

<Notice tone="warning" compact title="LogTide cannot run this rule. {consequence}">
  {#if list && problems.length > 0}
    <ul class="list-disc pl-5">
      {#each problems as problem (problem.code + problem.path)}
        <li class="break-words">{problem.message}</li>
      {/each}
    </ul>
  {/if}
  {#if asksForCount(problems)}
    <p>To be told when something happens more than a number of times, create an alert with a threshold.</p>
  {/if}
  {#snippet actions()}
    {#if asksForCount(problems)}<Button size="sm" variant="outline" class="h-8 max-md:h-11" href="/dashboard/alerts">Open alerts</Button>{/if}
  {/snippet}
</Notice>
