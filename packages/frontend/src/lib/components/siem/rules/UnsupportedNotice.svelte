<script lang="ts">
  import type { SigmaSupportProblem } from '@logtide/shared';
  import { asksForCount } from './unsupported';

  interface Props {
    /** What LogTide does with the rule, in one sentence. */
    consequence: string;
    problems: SigmaSupportProblem[];
    /** False where the problems are already listed on the page. */
    list?: boolean;
  }

  let { consequence, problems, list = true }: Props = $props();
</script>

<div role="status" class="space-y-1 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
  <p class="font-medium">LogTide cannot run this rule. {consequence}</p>
  {#if list && problems.length > 0}
    <ul class="list-disc pl-5">
      {#each problems as problem (problem.code + problem.path)}
        <li class="break-words">{problem.message}</li>
      {/each}
    </ul>
  {/if}
  {#if asksForCount(problems)}
    <p>
      To be told when something happens more than a number of times,
      <a class="underline underline-offset-2" href="/dashboard/alerts">create an alert with a threshold</a>.
    </p>
  {/if}
</div>
