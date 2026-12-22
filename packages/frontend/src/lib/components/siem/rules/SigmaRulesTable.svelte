<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { SigmaRuleListItem, SigmaRuleState } from '@logtide/shared';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn, DataTableSort } from '$lib/components/app/data-table';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import { sourceLabel } from './rule-source';
  import { getTacticName } from '@logtide/shared';
  import RuleStatus from './RuleStatus.svelte';
  import { MOVE_LABEL, statesFor } from './rule-states';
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

  const ruleHref = (rule: SigmaRuleListItem) => `/dashboard/security/rules/${rule.id}`;

  /** The quiet second line of a row. */
  const origin = (rule: SigmaRuleListItem) =>
    [
      hidden.includes('source') ? '' : sourceLabel(rule, packNames),
      hidden.includes('mitre') ? '' : (rule.mitreTactics ?? []).map(getTacticName).join(', '),
      rule.override ? 'Tuned' : '',
    ]
      .filter(Boolean)
      .join(' · ');

  function askDelete(rule: SigmaRuleListItem) {
    ruleToDelete = rule;
    deleteOpen = true;
  }

  // Svelte types template snippets loosely; the table wants the Snippet type.
  const snip = (s: unknown) => s as Snippet<[SigmaRuleListItem]>;

  const allColumns = $derived.by<DataTableColumn<SigmaRuleListItem>[]>(() => [
    { key: 'title', header: 'Name', sortable: true, class: 'w-full max-w-0 min-w-64', cell: snip(nameCell) },
    { key: 'tags', header: 'Labels', cell: snip(tagsCell) },
    { key: 'level', header: 'Severity', sortable: true, cell: snip(severityCell) },
    { key: 'status', header: 'Status', class: 'whitespace-nowrap', cell: snip(statusCell) },
    { key: 'hits7d', header: 'Hits (7d)', sortable: true, class: 'whitespace-nowrap text-right', cell: snip(hitsCell) },
    { key: 'lastFiredAt', header: 'Last fired', sortable: true, class: 'whitespace-nowrap', cell: snip(lastFiredCell) },
    { key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) },
  ]);
  const columns = $derived(allColumns.filter((c) => !hidden.includes(c.key)));
</script>

{#snippet mobileRow(rule: SigmaRuleListItem)}
  <div class="flex items-start gap-2">
    <div class="min-w-0 flex-1">
      <a
        href={ruleHref(rule)}
        class="block break-words text-sm font-medium leading-snug hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {rule.title}
      </a>
      {#if origin(rule)}<p class="mt-0.5 text-xs text-muted-foreground">{origin(rule)}</p>{/if}
    </div>
    {@render actionsCell(rule)}
  </div>
  <div class="mt-2 flex flex-wrap items-center gap-1.5">
    <SeverityBadge kind="severity" value={rule.level} />
    {@render statusCell(rule)}
  </div>
  <p class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
    <span><span class="tabular-nums">{rule.hits7d.toLocaleString('en-US')}</span> hits in 7d</span>
    {#if rule.testHits7d > 0}<span>{rule.testHits7d.toLocaleString('en-US')} in test</span>{/if}
    <span aria-hidden="true">·</span>
    {#if rule.lastFiredAt}
      <span>Last fired <Timestamp value={rule.lastFiredAt} relative /></span>
    {:else}
      <span>Never fired</span>
    {/if}
  </p>
{/snippet}

{#snippet nameCell(rule: SigmaRuleListItem)}
  <a
    href={ruleHref(rule)}
    title={rule.description ? `${rule.title}\n${rule.description}` : rule.title}
    class="block truncate rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
  >
    {rule.title}
  </a>
  {#if origin(rule)}<p class="truncate text-xs text-muted-foreground">{origin(rule)}</p>{/if}
{/snippet}

{#snippet statusCell(rule: SigmaRuleListItem)}
  <RuleStatus {rule} />
{/snippet}

{#snippet severityCell(rule: SigmaRuleListItem)}
  <SeverityBadge kind="severity" value={rule.level} />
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
          <a href={ruleHref(rule)} {...props}>Open</a>
        {/snippet}
      </DropdownMenu.DropdownMenuItem>
      {#if canManage}
        <DropdownMenu.DropdownMenuSeparator />
        {#each statesFor(rule).filter((s) => s.value !== rule.state) as state (state.value)}
          <DropdownMenu.DropdownMenuItem title={state.hint} disabled={movingId === rule.id} onclick={() => onState(rule, state.value)}>
            {MOVE_LABEL[state.value]}
          </DropdownMenu.DropdownMenuItem>
        {/each}
        <DropdownMenu.DropdownMenuSeparator />
      {/if}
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
  mobileSkeletonClass="h-28"
  rowLabel={(r: SigmaRuleListItem) => r.title}
  rowHref={ruleHref}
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
