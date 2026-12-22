<script lang="ts">
  import { LOG_LEVELS } from '@logtide/shared';
  import type { LogPattern, PatternsResponse } from '$lib/api/log-patterns';
  import ListFrame from '$lib/components/app/ListFrame.svelte';
  import Sparkline from '$lib/components/app/Sparkline.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import { changeText, countText } from './patterns-model';

  interface Props {
    result: PatternsResponse;
    onShowLogs: (query: string, window?: { from: string; to: string }) => void;
    onExclude: (clause: string) => void;
    onCreateAlert: (query: string) => void;
  }

  let { result, onShowLogs, onExclude, onCreateAlert }: Props = $props();

  /** Below this many logs a percentage says nothing. */
  const MIN_LOGS_FOR_SHARE = 20;

  let open = $state<string | null>(null);

  /** A large period where nothing could be compared needs no column for it. */
  const compared = $derived(
    result.comparison?.status === 'ok' &&
      (!result.comparison.windowed || result.patterns.some((pattern) => pattern.change)),
  );
  const shares = $derived(result.sampled >= MIN_LOGS_FOR_SHARE);

  function shareText(share: number): string {
    if (!shares) return '-';
    if (share === 0) return '0%';
    return share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`;
  }

  /** A pattern that is gone has its logs in the other period. */
  function showLogs(pattern: LogPattern) {
    const other = pattern.sampled === 0 ? result.comparison : undefined;
    onShowLogs(pattern.query!, other ? { from: other.from, to: other.to } : undefined);
  }
</script>

<ListFrame>
  <table class="w-full text-sm">
    <thead>
      <tr class="border-b text-left text-xs text-muted-foreground">
        <th scope="col" class="py-1.5 sm:w-16 pr-3 text-right font-medium">Share</th>
        <th scope="col" class="py-1.5 pr-3 text-right font-medium sm:w-20">Logs</th>
        {#if compared}
          <th scope="col" class="w-20 py-1.5 pr-3 text-right font-medium max-sm:hidden">Change</th>
        {/if}
        <th scope="col" class="py-1.5 pr-3 font-medium">Pattern</th>
        <th scope="col" class="py-1.5 font-medium max-sm:hidden">Service</th>
      </tr>
    </thead>
    <tbody>
      {#each result.patterns as pattern, i (pattern.id)}
        {@const change = changeText(pattern.change)}
        <tr class="border-b align-top">
          <td class="py-1.5 pr-3 text-right tabular-nums">{shareText(pattern.share)}</td>
          <td class="py-1.5 pr-3 text-right tabular-nums">{countText(pattern.count, result.exact)}</td>
          {#if compared}
            <td class="whitespace-nowrap py-1.5 pr-3 text-right font-medium tabular-nums max-sm:hidden">
              {#if change}
                {change}
              {:else}
                <span aria-hidden="true" class="text-muted-foreground">-</span>
                <span class="sr-only">not enough data</span>
              {/if}
            </td>
          {/if}
          <td class="py-1.5 pr-3">
            <button
              type="button"
              class="flex w-full min-w-24 items-start gap-1 rounded-sm text-left font-mono text-xs leading-5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-expanded={open === pattern.id}
              aria-controls="pattern-{i}"
              onclick={() => (open = open === pattern.id ? null : pattern.id)}
            >
              <ChevronRight class="mt-0.5 size-4 shrink-0 {open === pattern.id ? 'rotate-90' : ''}" aria-hidden="true" />
              <span class="line-clamp-2 break-all" dir="auto">{pattern.template}</span>
            </button>
            <!-- A phone has no room for the last columns: they go under the pattern. -->
            <p class="break-all pl-5 text-xs leading-5 text-muted-foreground sm:hidden" data-testid="pattern-under">
              {pattern.service}{#if compared && change}{', '}change {change}{/if}
            </p>
          </td>
          <td class="max-w-32 py-1.5 text-xs leading-5 [overflow-wrap:anywhere] max-sm:hidden">{pattern.service}</td>
        </tr>
        {#if open === pattern.id}
          <tr id="pattern-{i}" class="border-b bg-muted/40">
            <td colspan={compared ? 5 : 4} class="space-y-3 !p-3">
              <div class="flex flex-wrap items-center gap-x-6 gap-y-2">
                <div class="flex flex-wrap items-center gap-2">
                  {#each LOG_LEVELS.filter((level) => pattern.levels[level]) as level (level)}
                    <span class="flex items-center gap-1 text-xs tabular-nums">
                      <SeverityBadge kind="level" value={level} />
                      {countText(pattern.levels[level]!, result.exact)}
                    </span>
                  {/each}
                </div>
                {#if pattern.sampled > 0}
                  <div class="flex items-center gap-2 text-xs text-muted-foreground">
                    <span aria-hidden="true">Over time</span>
                    <Sparkline values={pattern.trend} label="Logs of this pattern over time" width={160} />
                  </div>
                {/if}
                {#if pattern.previousCount !== undefined && compared}
                  <span class="text-xs text-muted-foreground">
                    Other period: {countText(pattern.previousCount, result.comparison?.exact ?? result.exact)}
                  </span>
                {/if}
              </div>
              <div>
                <h4 class="mb-1 text-xs font-medium text-muted-foreground">Examples</h4>
                <ul class="space-y-1">
                  {#each pattern.examples as example, n (n)}
                    <li class="max-h-24 overflow-auto whitespace-pre-wrap break-all rounded bg-background px-2 py-1 font-mono text-xs" dir="auto">{example}</li>
                  {/each}
                </ul>
              </div>
              {#if pattern.query}
                <div class="flex flex-wrap items-center gap-2">
                  <Button size="sm" onclick={() => showLogs(pattern)}>Show logs</Button>
                  <Button size="sm" variant="outline" onclick={() => onCreateAlert(pattern.query!)}>Create alert</Button>
                  <Button size="sm" variant="outline" onclick={() => onExclude(`-(${pattern.query})`)}>Exclude</Button>
                </div>
                {#if pattern.approximate}
                  <p class="text-xs text-warning-text">
                    Approximate: this search can also match logs outside the pattern, so Exclude can hide more than it.
                  </p>
                {/if}
                {#if !result.exact}
                  <p class="text-xs text-muted-foreground">
                    Checked against the sampled logs only: others may match too.
                  </p>
                {/if}
              {:else}
                <p class="text-xs text-muted-foreground">
                  This pattern has no fixed text to search for, so it cannot be opened as a search.
                </p>
              {/if}
            </td>
          </tr>
        {/if}
      {/each}
      {#if result.other}
        <tr class="border-b text-muted-foreground">
          <td class="py-1.5 pr-3 text-right tabular-nums">{shareText(result.other.share)}</td>
          <td class="py-1.5 pr-3 text-right tabular-nums">{countText(result.other.count, result.exact)}</td>
          {#if compared}<td class="max-sm:hidden"></td>{/if}
          <td class="py-1.5 pr-3" colspan="2">Other</td>
        </tr>
      {/if}
    </tbody>
  </table>
</ListFrame>
