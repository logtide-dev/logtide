<!-- A bar for each of the last 7 days: is the rule quiet, steady, or going wild. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { formatDateTime } from '$lib/utils/datetime';
  import { ruleDays, type RuleDay } from './rule-days';

  interface Props {
    organizationId: string;
    ruleId: string;
    /** Count what it found in test. */
    test: boolean;
    /** Detections of the 7 days: a new number reads the days again, none needs no reading. */
    hits: number;
  }

  let { organizationId, ruleId, test, hits }: Props = $props();

  let days = $state.raw<RuleDay[] | null>(null);
  let failed = $state(false);
  let sequence = 0;

  const key = $derived(`${ruleId} ${test}`);
  $effect(() => {
    void key;
    untrack(() => (days = null));
  });
  $effect(() => {
    void key;
    if (hits === 0) return;
    untrack(() => void load());
  });

  async function load() {
    const current = ++sequence;
    failed = false;
    try {
      const next = await ruleDays(organizationId, ruleId, test);
      if (current === sequence) days = next;
    } catch {
      if (current === sequence) failed = true;
    }
  }

  const max = $derived(Math.max(1, ...(days ?? []).map((d) => d.count)));
  const label = (d: RuleDay) => {
    void $displayPreferences;
    return `24 hours from ${formatDateTime(d.from)}: ${d.count.toLocaleString('en-US')}`;
  };
</script>

<!-- One height in every state: nothing moves when the numbers come. -->
<figure class="w-full">
  <div class="h-16 border-b" aria-busy={hits > 0 && !days && !failed}>
    {#if hits === 0}
      <p class="flex h-full items-center text-xs text-muted-foreground">Nothing in the last 7 days</p>
    {:else if failed && !days}
      <p class="flex h-full items-center text-xs text-muted-foreground">The days could not be loaded</p>
    {:else if days}
      <ul class="flex h-full items-end gap-0.5" aria-label="Detections in each of the last 7 days">
        {#each days as day (day.from.getTime())}
          <li class="group flex h-full flex-1 items-end" title={label(day)}>
            <span class="sr-only">{label(day)}</span>
            <span
              class="block w-full rounded-t bg-primary group-hover:opacity-80"
              style="height: {day.count === 0 ? 0 : Math.max(4, (day.count / max) * 100)}%"
              aria-hidden="true"
            ></span>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
  <figcaption class="mt-1 flex justify-between text-xs text-muted-foreground">
    <span>7 days ago</span><span>{days && hits > 0 ? `busiest day ${max.toLocaleString('en-US')}` : ''}</span><span>now</span>
  </figcaption>
</figure>
