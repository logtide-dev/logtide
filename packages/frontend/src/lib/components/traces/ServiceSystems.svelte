<script lang="ts">
  import { untrack } from 'svelte';
  import Database from '@lucide/svelte/icons/database';
  import ListEnd from '@lucide/svelte/icons/list-end';
  import { tracesAPI, type SpanGroupBy } from '$lib/api/traces';
  import { createLatest } from '$lib/utils/latest';
  import { systemIcon } from './system-icons';
  import { attrText } from './span-semantics';

  interface Props {
    projectId: string | string[];
    service: string;
    range: { from: Date; to: Date };
  }

  let { projectId, service, range }: Props = $props();

  type System = { value: string; kind: 'database' | 'queue' };
  let systems = $state.raw<System[]>([]);
  const guard = createLatest();

  // Attributes are only read over 7 days: the last ones of a longer range.
  const ATTRIBUTE_RANGE_MS = 7 * 24 * 60 * 60 * 1000;
  const from = $derived(new Date(Math.max(range.from.getTime(), range.to.getTime() - ATTRIBUTE_RANGE_MS)));
  const shortened = $derived(from > range.from);

  $effect(() => {
    const query = { projectId, service: [service], from: from.toISOString(), to: range.to.toISOString() };
    untrack(() => void load(query));
  });

  /** The values of `db.system` or `messaging.system` on the spans of the service, most used first. */
  async function load(query: { projectId: string | string[]; service: string[]; from: string; to: string }) {
    const isCurrent = guard.begin();
    systems = [];
    const read = async (kind: System['kind'], groupBy: SpanGroupBy[]) => {
      const { groups } = await tracesAPI.aggregateSpans({ ...query, groupBy, limit: 20 });
      return groups.flatMap((g) => {
        const value = g.values.find((v) => v !== null && v !== '');
        return value ? [{ value, kind }] : [];
      });
    };
    try {
      const found = (
        await Promise.all([read('database', ['attr:db.system', 'attr:db.system.name']), read('queue', ['attr:messaging.system'])])
      ).flat();
      if (isCurrent()) systems = found.filter((s, i) => found.findIndex((o) => o.value === s.value && o.kind === s.kind) === i);
    } catch {
      // Extra detail of the panel: without it the panel is as before.
    }
  }
</script>

{#if systems.length > 0}
  <div>
    <p class="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Databases and queues</p>
    {#if shortened}<p class="mb-2 text-xs text-muted-foreground">From the last 7 days of the range.</p>{/if}
    <ul class="space-y-1.5">
      {#each systems as s (`${s.kind}:${s.value}`)}
        {@const icon = systemIcon(attrText(s.value))}
        <li class="flex items-center gap-2 text-sm">
          {#if icon && !icon.glyph}
            <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" class="shrink-0 text-muted-foreground" aria-hidden="true"><path d={icon.path} /></svg>
          {:else if s.kind === 'queue'}
            <ListEnd class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          {:else}
            <Database class="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          {/if}
          <span class="truncate">{icon?.title ?? attrText(s.value)}</span>
        </li>
      {/each}
    </ul>
  </div>
{/if}
