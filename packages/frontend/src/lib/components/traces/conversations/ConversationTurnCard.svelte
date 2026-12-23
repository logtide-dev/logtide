<script lang="ts">
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import Wrench from '@lucide/svelte/icons/wrench';
  import type { ConversationTurn } from '$lib/api/traces';
  import { traceDetailUrl } from '$lib/utils/trace-links';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Markdown from '$lib/components/app/Markdown.svelte';
  import { Button } from '$lib/components/ui/button';
  import { formatDuration } from '../format';
  import CostValue from '../CostValue.svelte';
  import GoLink from '$lib/components/app/GoLink.svelte';

  interface Props {
    turn: ConversationTurn;
    /** Name of the turn's project, shown when the conversation spans several. */
    projectName?: string | null;
  }

  let { turn, projectName = null }: Props = $props();

  const fmt = (n: number) => n.toLocaleString('en-US');
  const href = $derived(traceDetailUrl(turn.traceId, turn.projectId, turn.spanId));
</script>

{#snippet text(value: string | null, truncated: boolean, missing: string)}
  {#if value}
    <Markdown source={truncated ? `${value}...` : value} class="text-sm leading-relaxed" />
    {#if truncated}
      <GoLink class="text-xs" {href}>Read it all in the trace</GoLink>
    {/if}
  {:else}
    <p class="text-sm text-muted-foreground">{missing}</p>
  {/if}
{/snippet}

<li
  data-turn={`${turn.projectId}:${turn.traceId}`}
  data-list-row
  tabindex="-1"
  class="scroll-mt-4 rounded-lg border bg-card text-card-foreground {turn.errors > 0 ? 'border-destructive/40' : ''}"
>
  <div class="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-4 py-2 text-xs text-muted-foreground">
    <h2 class="text-sm font-semibold text-foreground">Turn {fmt(turn.index)}</h2>
    {#if projectName}<span class="rounded border px-1.5 py-0.5 text-[11px] text-foreground" data-testid="turn-project">{projectName}</span>{/if}
    <Timestamp value={turn.startedAt} precision="second" />
    <span class="tabular-nums">{formatDuration(turn.durationMs)}</span>
    <span class="tabular-nums">{fmt(turn.calls)} {turn.calls === 1 ? 'model call' : 'model calls'}</span>
    <span class="tabular-nums" title="{fmt(turn.inputTokens)} in, {fmt(turn.outputTokens)} out">
      {fmt(turn.inputTokens + turn.outputTokens)} tokens
    </span>
    {#if turn.cost && (turn.cost.usd !== null || turn.cost.partial)}<CostValue cost={turn.cost} />{/if}
    {#if turn.models.length > 0}<span class="font-mono">{turn.models.join(', ')}</span>{/if}
    {#if turn.errors > 0}
      <span class="font-medium text-destructive-text">{fmt(turn.errors)} {turn.errors === 1 ? 'error' : 'errors'}</span>
    {/if}
    <Button variant="ghost" size="sm" class="ml-auto h-7 gap-1 px-2 text-xs" {href} data-list-open>
      Open trace
      <ArrowUpRight class="size-3.5" aria-hidden="true" />
    </Button>
  </div>

  <div class="space-y-3 p-4">
    <div class="ml-auto w-fit max-w-[85%] rounded-lg border border-primary/20 bg-primary/10 px-3 py-2" data-role="user">
      {@render text(turn.question, turn.questionTruncated, 'No user message recorded')}
    </div>

    {#if turn.tools.length > 0}
      <ul class="flex flex-wrap gap-1.5" aria-label="Tools used">
        {#each turn.tools as tool, i (i)}
          <li
            class="inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs {tool.error ? 'border-destructive/40 text-destructive-text' : 'text-muted-foreground'}"
          >
            <Wrench class="size-3" aria-hidden="true" />
            <span class="font-mono">{tool.name}</span>
            <span class="tabular-nums">{formatDuration(tool.durationMs)}</span>
            {#if tool.error}<span>failed</span>{/if}
          </li>
        {/each}
      </ul>
    {/if}

    <div class="w-fit max-w-[85%] rounded-lg border bg-muted/40 px-3 py-2" data-role="assistant">
      {@render text(turn.answer, turn.answerTruncated, turn.errors > 0 ? 'This turn failed before an answer' : 'No answer recorded')}
    </div>
  </div>
</li>
