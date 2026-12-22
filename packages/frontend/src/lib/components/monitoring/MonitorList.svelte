<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { monitoringStore } from '$lib/stores/monitoring';
  import { toastStore } from '$lib/stores/toast';
  import type { Monitor } from '$lib/api/monitoring';
  import Button from '$lib/components/ui/button/button.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import ListSearch from '$lib/components/app/ListSearch.svelte';
  import MoreActions from '$lib/components/app/MoreActions.svelte';
  import StateBadge from '$lib/components/app/StateBadge.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import CalendarClock from '@lucide/svelte/icons/calendar-clock';
  import Activity from '@lucide/svelte/icons/activity';
  import Copy from '@lucide/svelte/icons/copy';
  import Globe from '@lucide/svelte/icons/globe';
  import Heart from '@lucide/svelte/icons/heart';
  import Network from '@lucide/svelte/icons/network';
  import Pause from '@lucide/svelte/icons/pause';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Play from '@lucide/svelte/icons/play';
  import Plus from '@lucide/svelte/icons/plus';
  import ShieldCheck from '@lucide/svelte/icons/shield-check';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Wifi from '@lucide/svelte/icons/wifi';
  import MonitorSummaryCards from './MonitorSummaryCards.svelte';
  import { projectLabel } from '$lib/utils/scope-projects';
  import {
    daysLeftLabel,
    domainStateKey,
    domainStateLabel,
    filterMonitors,
    formatResponseTime,
    monitorStateKey,
    monitorStateLabel,
    monitorTitle,
    monitorTypeLabel,
    type MonitorStatusFilter,
  } from './monitor-meta';

  interface Props {
    monitors: Monitor[];
    loading: boolean;
    orgId: string;
    status?: MonitorStatusFilter;
    q?: string;
    onEdit: (m: Monitor) => void;
    onDuplicate: (m: Monitor) => void;
    onChanged: () => void;
    onCreate?: () => void;
    /** Owners and admins change monitors; members only read them. */
    canManage?: boolean;
    /** Projects of the list, to label each row. Set only when the list spans several projects. */
    projects?: { id: string; name: string }[];
  }

  let {
    monitors,
    loading,
    orgId,
    status = $bindable('all'),
    q = $bindable(''),
    onEdit,
    onDuplicate,
    onChanged,
    onCreate,
    canManage = true,
    projects = [],
  }: Props = $props();

  let togglingId = $state<string | null>(null);
  let deleteTarget = $state<Monitor | null>(null);
  let deleteOpen = $state(false);
  let pauseTarget = $state<Monitor | null>(null);
  let pauseOpen = $state(false);

  const filtered = $derived(filterMonitors(monitors, status, q));
  const filtersActive = $derived(status !== 'all' || q.trim() !== '');

  function clearFilters() {
    status = 'all';
    q = '';
  }

  function typeIcon(type: Monitor['type']) {
    if (type === 'http') return Globe;
    if (type === 'tcp') return Wifi;
    if (type === 'ssl') return ShieldCheck;
    if (type === 'dns') return Network;
    if (type === 'log_heartbeat') return Activity;
    if (type === 'domain') return CalendarClock;
    return Heart;
  }

  /** Pausing a monitor that is down needs a confirmation: it closes the incident and stops the checks. */
  function requestToggle(m: Monitor) {
    if (m.enabled && m.type !== 'domain' && m.status?.status === 'down') {
      pauseTarget = m;
      pauseOpen = true;
      return;
    }
    return toggleEnabled(m);
  }

  async function toggleEnabled(m: Monitor) {
    togglingId = m.id;
    try {
      await monitoringStore.update(m.id, orgId, { enabled: !m.enabled });
      toastStore.success(m.enabled ? 'Monitor paused' : 'Monitor resumed');
      onChanged();
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not update the monitor');
    } finally {
      togglingId = null;
    }
  }

  function askDelete(m: Monitor) {
    deleteTarget = m;
    deleteOpen = true;
  }

  async function confirmDelete() {
    const m = deleteTarget;
    if (!m) return;
    try {
      await monitoringStore.delete(m.id, orgId);
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not delete the monitor');
      throw err;
    }
    toastStore.success('Monitor deleted');
    onChanged();
  }

  type Cell = DataTableColumn<Monitor>['cell'];

  const columns: DataTableColumn<Monitor>[] = [
    { key: 'name', header: 'Name', main: true, cell: nameCell as unknown as Cell },
    { key: 'status', header: 'Status', priority: 1, fold: 'plain', cell: statusCell as unknown as Cell },
    { key: 'type', header: 'Type', priority: 4, fold: 'plain', cell: typeCell as unknown as Cell },
    { key: 'response', header: 'Response', priority: 2, cell: responseCell as unknown as Cell },
    { key: 'checked', header: 'Last checked', priority: 3, cell: checkedCell as unknown as Cell },
    { key: 'actions', header: 'Actions', cell: actionsCell as unknown as Cell },
  ];
</script>

{#snippet statusCell(m: Monitor)}
  {@const domain = m.type === 'domain'}
  <StateBadge
    state={domain ? domainStateKey(m) : monitorStateKey(m.status?.status, m.enabled)}
    label={domain ? domainStateLabel(m) : monitorStateLabel(m.status?.status, m.enabled)}
  />
{/snippet}

{#snippet nameCell(m: Monitor)}
  <div class="min-w-0">
    <a
      href="/dashboard/uptime/{m.id}"
      class="block truncate rounded-sm font-medium hover:text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      {monitorTitle(m)}
    </a>
    {#if m.displayName?.trim()}
      <p class="truncate text-xs text-muted-foreground">{m.name}</p>
    {/if}
    {#if projects.length > 1}
      <p class="truncate text-xs text-muted-foreground" data-testid="monitor-project">{projectLabel(projects, m.projectId)}</p>
    {/if}
    {#if m.status?.incidentId}
      <p class="text-xs">
        <a
          href="/dashboard/incidents/{m.status.incidentId}"
          class="text-destructive-text hover:underline"
        >
          Open incident
        </a>
      </p>
    {/if}
  </div>
{/snippet}

{#snippet typeCell(m: Monitor)}
  {@const Icon = typeIcon(m.type)}
  <span class="inline-flex items-center gap-1.5 text-muted-foreground">
    <Icon class="h-3.5 w-3.5" aria-hidden="true" />
    {monitorTypeLabel(m.type)}
  </span>
{/snippet}

{#snippet responseCell(m: Monitor)}
  <span class="text-muted-foreground">
    {m.type === 'domain'
      ? daysLeftLabel(m.status?.detail?.daysRemaining)
      : formatResponseTime(m.status?.responseTimeMs)}
  </span>
{/snippet}

{#snippet checkedCell(m: Monitor)}
  <span class="text-xs text-muted-foreground">
    {#if m.status?.lastCheckedAt}
      <Timestamp value={m.status.lastCheckedAt} relative />
    {:else}
      -
    {/if}
  </span>
{/snippet}

{#snippet mobileRow(m: Monitor)}
  <div class="space-y-1.5">
    <div class="flex items-center justify-between gap-2">
      {@render statusCell(m)}
      <span class="ml-auto text-sm font-medium tabular-nums">
        {m.type === 'domain'
          ? daysLeftLabel(m.status?.detail?.daysRemaining)
          : formatResponseTime(m.status?.responseTimeMs)}
      </span>
      {@render actionsCell(m)}
    </div>
    {@render nameCell(m)}
  </div>
{/snippet}

{#snippet actionsCell(m: Monitor)}
  {#if canManage}
    <MoreActions
      row
      label="Actions for {monitorTitle(m)}"
      actions={[
        {
          label: m.enabled ? 'Pause' : 'Resume',
          icon: m.enabled ? Pause : Play,
          disabled: togglingId === m.id,
          onSelect: () => void requestToggle(m),
        },
        { label: 'Edit', icon: Pencil, onSelect: () => onEdit(m) },
        { label: 'Duplicate', icon: Copy, onSelect: () => onDuplicate(m) },
        { label: 'Delete', icon: Trash2, destructive: true, onSelect: () => askDelete(m) },
      ]}
    />
  {/if}
{/snippet}

{#if !loading && monitors.length === 0}
  <!-- As tall as the skeletons it replaces, so nothing under it jumps. -->
  <div class="min-h-[70vh]">
  <EmptyState
    variant="no-data"
    icon={Activity as never}
    title="No monitors yet"
    description="Create a monitor to track the uptime and health of your services."
  >
    {#snippet actions()}
      {#if onCreate && canManage}
        <Button {@attach shortcutKey(PAGE_KEYS.create, 'New monitor')} size="sm" onclick={onCreate}>
          <Plus class="mr-2 h-4 w-4" />
          Create monitor
        </Button>
      {/if}
    {/snippet}
  </EmptyState>
  </div>
{:else}
  <div class="space-y-4">
    <MonitorSummaryCards {monitors} bind:status />

    <ListFilters>
      <ListSearch label="Search monitors" placeholder="Search by name, target or type" bind:value={q} />
      {#if filtersActive}
        <Button variant="ghost" size="sm" onclick={clearFilters}>Clear filters</Button>
      {/if}
    </ListFilters>

    {#if !loading && filtered.length === 0}
      <EmptyState
        variant="no-results"
        title="No monitors match these filters"
        description="Try a different search or status."
      >
        {#snippet actions()}
          <Button variant="outline" size="sm" onclick={clearFilters}>Clear filters</Button>
        {/snippet}
      </EmptyState>
    {:else}
      <ListPanel label="Monitors" count={filtered.length} noun={['monitor', 'monitors']} {loading}>
        <DataTable
          {columns}
          rows={filtered}
          rowKey={(m: Monitor) => m.id}
          rowHref={(m: Monitor) => `/dashboard/uptime/${m.id}`}
          {loading}
          mobileRow={mobileRow as unknown as Cell}
          mobileSkeletonClass="h-32"
        />
      </ListPanel>
    {/if}
  </div>
{/if}

<ConfirmDialog
  bind:open={pauseOpen}
  title="Pause a monitor that is down"
  description={pauseTarget
    ? `"${monitorTitle(pauseTarget)}" is down right now. Pausing it stops the checks and closes its open incident without a recovery notification. The service is not fixed, and nobody will be alerted about it until you resume the monitor.`
    : undefined}
  confirmLabel="Pause monitor"
  destructive={false}
  onConfirm={() => (pauseTarget ? toggleEnabled(pauseTarget) : undefined)}
/>

<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete monitor"
  description={deleteTarget
    ? `This permanently deletes "${monitorTitle(deleteTarget)}" and its check history. Its open incident, if any, is resolved.`
    : undefined}
  confirmLabel="Delete monitor"
  onConfirm={confirmDelete}
/>
