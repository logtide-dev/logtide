<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { SigmaRuleListItem, SigmaRuleState } from '@logtide/shared';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import MitreTacticBadge from '$lib/components/siem/shared/MitreTacticBadge.svelte';
  import { Button } from '$lib/components/ui/button';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import { sourceLabel } from './rule-source';
  import { getTacticName } from '@logtide/shared';
  import ReadinessBadge from './ReadinessBadge.svelte';
  import RuleStateField from './RuleStateField.svelte';
  import { ignoresCount, IGNORES_COUNT_TEXT } from './readiness';
  import * as Popover from '$lib/components/ui/popover';
  import { formatDateTime } from '$lib/utils/datetime';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';

  interface Props {
    rules: SigmaRuleListItem[];
    loading: boolean;
    selected?: string[];
    sort?: DataTableSort;
    /** The rule whose state is being saved. */
    movingId: string | null;
    onState: (rule: SigmaRuleListItem, state: SigmaRuleState) => void;
    /** Pack id to display name, used for the Source column. */
    packNames?: Record<string, string>;
    onEditDestinations?: (rule: SigmaRuleListItem) => void;
    onDelete?: (rule: SigmaRuleListItem) => void | Promise<void>;
    /** Owners and admins change rules; members only read them. */
    canManage?: boolean;
    /** Column keys left out. */
    hidden?: string[];
  }

  let {
    rules,
    loading,
    selected = $bindable([]),
    sort = $bindable(undefined),
    movingId,
    onState,
    packNames = {},
    onEditDestinations,
    onDelete,
    canManage = true,
    hidden = ['tags'],
  }: Props = $props();

  let deleteOpen = $state(false);
  let ruleToDelete = $state<SigmaRuleListItem | null>(null);

  const MAX_TACTICS = 2;
  const tacticsText = (rule: SigmaRuleListItem) => (rule.mitreTactics ?? []).map(getTacticName).join(', ');

  function askDelete(rule: SigmaRuleListItem) {
    ruleToDelete = rule;
    deleteOpen = true;
  }

  // Svelte types template snippets loosely; the table wants the Snippet type.
  const snip = (s: unknown) => s as Snippet<[SigmaRuleListItem]>;

  const allColumns = $derived.by<DataTableColumn<SigmaRuleListItem>[]>(() => [
    { key: 'title', header: 'Name', sortable: true, class: 'min-w-[14rem]', cell: snip(nameCell) },
    { key: 'level', header: 'Severity', sortable: true, cell: snip(severityCell) },
    { key: 'readiness', header: 'Can it match', cell: snip(readinessCell) },
    { key: 'mitre', header: 'MITRE', class: 'hidden 2xl:table-cell', cell: snip(mitreCell) },
    { key: 'source', header: 'Source', class: 'hidden 2xl:table-cell', cell: snip(sourceCell) },
    { key: 'tags', header: 'Labels', cell: snip(tagsCell) },
    { key: 'state', header: 'State', cell: snip(stateCell) },
    { key: 'hits7d', header: 'Hits (7d)', sortable: true, class: 'text-right', cell: snip(hitsCell) },
    { key: 'lastFiredAt', header: 'Last fired', sortable: true, cell: snip(lastFiredCell) },
    { key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) },
  ]);
  const columns = $derived(allColumns.filter((c) => !hidden.includes(c.key)));
</script>

{#snippet marks(rule: SigmaRuleListItem)}
  {#if ignoresCount(rule)}
    <Popover.Root>
      <Popover.Trigger
        class="rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-9 max-md:px-3"
        aria-label="Ignores the count: what it means for {rule.title}"
      >
        Ignores the count
      </Popover.Trigger>
      <Popover.Content class="w-80 max-w-[calc(100vw-2rem)] space-y-2 text-sm" align="start">
        <p>{IGNORES_COUNT_TEXT.what}</p>
        <p><span class="font-medium">What you can do:</span> {IGNORES_COUNT_TEXT.fix}</p>
      </Popover.Content>
    </Popover.Root>
  {/if}
  {#if rule.override}
    <span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">
      Tuned
    </span>
  {/if}
  {#if rule.evaluationErrors > 0}
    <span class="rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning-text">
      Not evaluated on {rule.evaluationErrors.toLocaleString('en-US')} {rule.evaluationErrors === 1 ? 'log' : 'logs'}
      <span class="sr-only">: it may have missed detections, open the rule to see why</span>
    </span>
  {/if}
  {#if rule.quietUntil && new Date(rule.quietUntil).getTime() > Date.now()}
    <span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">
      Quiet until {formatDateTime(rule.quietUntil)}
      <span class="sr-only">: matches are recorded, but open no incident and notify nobody</span>
    </span>
  {/if}
{/snippet}

{#snippet stateCell(rule: SigmaRuleListItem)}
  <RuleStateField {rule} disabled={movingId === rule.id || !canManage} onChange={(state) => onState(rule, state)} />
{/snippet}

{#snippet mobileRow(rule: SigmaRuleListItem)}
  {@const tactics = rule.mitreTactics ?? []}
  <div class="flex items-start gap-2">
    <div class="min-w-0 flex-1">
      <a
        href="/dashboard/security/rules/{rule.id}"
        class="block text-sm font-medium leading-snug hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {rule.title}
      </a>
      {#if rule.description}
        <p class="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{rule.description}</p>
      {/if}
    </div>
    {@render stateCell(rule)}
    {@render actionsCell(rule)}
  </div>
  <div class="mt-2 flex flex-wrap items-center gap-1.5">
    <SeverityBadge kind="severity" value={rule.level} />
    {#each tactics.slice(0, 1) as tactic (tactic)}
      <MitreTacticBadge {tactic} clickable={false} />
    {/each}
    {#if tactics.length > 1}
      <span class="text-xs text-muted-foreground">+{tactics.length - 1}</span>
    {/if}
    <ReadinessBadge {rule} />
    {@render marks(rule)}
  </div>
  <p class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
    <span>{sourceLabel(rule, packNames)}</span>
    <span aria-hidden="true">·</span>
    <span><span class="tabular-nums">{rule.hits7d.toLocaleString('en-US')}</span> hits in 7d</span>
    <span aria-hidden="true">·</span>
    {#if rule.lastFiredAt}
      <span>Last fired <Timestamp value={rule.lastFiredAt} relative /></span>
    {:else}
      <span>Never fired</span>
    {/if}
  </p>
{/snippet}

{#snippet nameCell(rule: SigmaRuleListItem)}
  <div class="min-w-0">
    <a
      href="/dashboard/security/rules/{rule.id}"
      class="font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {rule.title}
    </a>
    {#if rule.description}
      <p class="max-w-[16rem] truncate text-xs text-muted-foreground 2xl:max-w-md">{rule.description}</p>
    {/if}
    {#if rule.override || rule.quietUntil || rule.evaluationErrors > 0 || ignoresCount(rule)}
      <div class="mt-1 flex flex-wrap gap-1">{@render marks(rule)}</div>
    {/if}
    <!-- Below 2xl the table has no room for these two columns: they sit under the name. -->
    {#if !hidden.includes('source') || !hidden.includes('mitre')}
      <p class="mt-0.5 text-xs text-muted-foreground 2xl:hidden">
        {[
          hidden.includes('source') ? '' : sourceLabel(rule, packNames),
          hidden.includes('mitre') ? '' : tacticsText(rule),
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
    {/if}
  </div>
{/snippet}

{#snippet readinessCell(rule: SigmaRuleListItem)}
  <ReadinessBadge {rule} />
{/snippet}

{#snippet severityCell(rule: SigmaRuleListItem)}
  <SeverityBadge kind="severity" value={rule.level} />
{/snippet}

{#snippet mitreCell(rule: SigmaRuleListItem)}
  {@const tactics = rule.mitreTactics ?? []}
  {#if tactics.length === 0}
    <span class="text-muted-foreground">-</span>
  {:else}
    <div class="flex flex-wrap items-center gap-1">
      {#each tactics.slice(0, MAX_TACTICS) as tactic (tactic)}
        <MitreTacticBadge {tactic} clickable={false} />
      {/each}
      {#if tactics.length > MAX_TACTICS}
        <span class="text-xs text-muted-foreground">+{tactics.length - MAX_TACTICS}</span>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet sourceCell(rule: SigmaRuleListItem)}
  <span class="text-sm">{sourceLabel(rule, packNames)}</span>
{/snippet}

{#snippet tagsCell(rule: SigmaRuleListItem)}
  {#if rule.tags?.length}
    <ul class="flex max-w-xs flex-wrap gap-1">
      {#each rule.tags as tag (tag)}
        <li class="break-all rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs">{tag}</li>
      {/each}
    </ul>
  {:else}
    <span class="text-muted-foreground">-</span>
  {/if}
{/snippet}

{#snippet hitsCell(rule: SigmaRuleListItem)}
  <span class="tabular-nums">{rule.hits7d.toLocaleString('en-US')}</span>
  {#if rule.testHits7d > 0}
    <span class="block text-xs tabular-nums text-muted-foreground">{rule.testHits7d.toLocaleString('en-US')} in test</span>
  {/if}
{/snippet}

{#snippet lastFiredCell(rule: SigmaRuleListItem)}
  {#if rule.lastFiredAt}
    <Timestamp value={rule.lastFiredAt} relative />
  {:else}
    <span class="text-muted-foreground">Never</span>
  {/if}
{/snippet}

{#snippet actionsCell(rule: SigmaRuleListItem)}
  <DropdownMenu.DropdownMenu>
    <DropdownMenu.DropdownMenuTrigger
      class="inline-flex size-8 items-center justify-center rounded-md hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label="Actions for {rule.title}"
    >
      <Ellipsis class="size-4" aria-hidden="true" />
    </DropdownMenu.DropdownMenuTrigger>
    <DropdownMenu.DropdownMenuContent align="end" class="w-48">
      <DropdownMenu.DropdownMenuItem>
        {#snippet child({ props })}
          <a href="/dashboard/security/rules/{rule.id}" {...props}>Open</a>
        {/snippet}
      </DropdownMenu.DropdownMenuItem>
      {#if onEditDestinations}
        <DropdownMenu.DropdownMenuItem onclick={() => onEditDestinations?.(rule)}>
          Edit destinations
        </DropdownMenu.DropdownMenuItem>
      {/if}
      {#if onDelete}
        <DropdownMenu.DropdownMenuSeparator />
        <DropdownMenu.DropdownMenuItem
          class="text-destructive-text"
          onclick={() => askDelete(rule)}
        >
          Delete
        </DropdownMenu.DropdownMenuItem>
      {/if}
    </DropdownMenu.DropdownMenuContent>
  </DropdownMenu.DropdownMenu>
{/snippet}

<DataTable
  {columns}
  rows={rules}
  rowKey={(r: SigmaRuleListItem) => r.id}
  {loading}
  selectable={canManage}
  bind:selected
  bind:sort
  mobileRow={snip(mobileRow)}
  rowLabel={(r: SigmaRuleListItem) => r.title}
/>

<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete rule"
  description={ruleToDelete
    ? `Delete "${ruleToDelete.title}"? Its exceptions and the linked alert rule are removed too. This cannot be undone.`
    : ''}
  confirmLabel="Delete rule"
  onConfirm={async () => {
    if (ruleToDelete) await onDelete?.(ruleToDelete);
  }}
/>
