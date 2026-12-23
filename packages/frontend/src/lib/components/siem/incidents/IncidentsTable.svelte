<script lang="ts">
	import type { Snippet } from 'svelte';
	import {
		suggestedPriority,
		type IncidentListItem,
		type IncidentSortKey,
		type OrganizationMemberWithUser,
	} from '@logtide/shared';
	import TlpBadge from './TlpBadge.svelte';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import Avatar from '$lib/components/app/Avatar.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import IncidentStatusBadge from './IncidentStatusBadge.svelte';
	import IncidentSourceBadge from './IncidentSourceBadge.svelte';
	import { INCIDENT_SOURCE_LABEL, incidentLastEventAt } from './incident-model';

	interface Props {
		incidents: IncidentListItem[];
		members: OrganizationMemberWithUser[];
		projectNames: Record<string, string>;
		loading: boolean;
		selected?: string[];
		total: number;
		page: number;
		pageSize: number;
		onPageChange: (page: number) => void;
		empty?: Snippet;
		sort?: IncidentSortKey;
		order?: 'asc' | 'desc';
		onSortChange?: (sort: IncidentSortKey, order: 'asc' | 'desc') => void;
	}

	let {
		incidents,
		members,
		projectNames,
		loading,
		selected = $bindable([]),
		total,
		page,
		pageSize,
		onPageChange,
		empty,
		sort,
		order = 'desc',
		onSortChange,
	}: Props = $props();

	/** Column key of each sort key the API takes. */
	const SORT_COLUMNS: Record<IncidentSortKey, string> = {
		severity: 'severity',
		priority: 'priority',
		tlp: 'tlp',
		title: 'title',
		created_at: 'age',
		last_event_at: 'lastEvent',
	};

	const tableSort = $derived(sort ? { key: SORT_COLUMNS[sort], dir: order } : undefined);

	function setSort(next: { key: string; dir: 'asc' | 'desc' } | undefined) {
		if (!next) return;
		const key = (Object.keys(SORT_COLUMNS) as IncidentSortKey[]).find((k) => SORT_COLUMNS[k] === next.key);
		if (key) onSortChange?.(key, next.dir);
	}

	const hrefOf = (i: IncidentListItem) => `/dashboard/incidents/${i.id}`;

	const priorityOf = (i: IncidentListItem) => i.priority ?? suggestedPriority(i.severity);

	function sourceOf(i: IncidentListItem): string {
		return INCIDENT_SOURCE_LABEL[i.source as keyof typeof INCIDENT_SOURCE_LABEL] ?? i.source;
	}

	function projectLabel(i: IncidentListItem): string {
		if (!i.projectId) return 'All projects';
		return i.project?.name ?? projectNames[i.projectId] ?? 'Unknown project';
	}

	function assigneeOf(i: IncidentListItem): { name: string; email?: string } | null {
		if (!i.assigneeId) return null;
		const member = members.find((m) => m.user.id === i.assigneeId);
		if (member) return { name: member.user.name || member.user.email, email: member.user.email };
		// Left the organization: never blank.
		return { name: 'Unknown user' };
	}

	// Snippets declared in the template are typed loosely by svelte-check.
	const asCell = (s: unknown) => s as Snippet<[IncidentListItem]>;

	const columns: DataTableColumn<IncidentListItem>[] = [
		{ key: 'title', header: 'Title', sortable: true, main: true, class: 'min-w-[19rem]', cell: asCell(titleCell) },
		{ key: 'status', header: 'Status', priority: 2, class: 'w-px', fold: 'plain', cell: asCell(statusCell) },
		{ key: 'severity', header: 'Severity', sortable: true, priority: 1, class: 'w-px', fold: 'plain', cell: asCell(severityCell) },
		{ key: 'priority', header: 'Priority', sortable: true, priority: 4, fold: priorityOf, cell: asCell(priorityCell) },
		{ key: 'tlp', header: 'TLP', sortable: true, priority: 6, fold: (i) => (i.tlp ? `TLP ${i.tlp}` : null), cell: asCell(tlpCell) },
		{ key: 'assignee', header: 'Assignee', priority: 5, fold: (i) => assigneeOf(i)?.name, cell: asCell(assigneeCell) },
		{ key: 'lastEvent', header: 'Last event', sortable: true, priority: 3, cell: asCell(lastEventCell) },
		{ key: 'age', header: 'Age', sortable: true, priority: 7, fold: false, cell: asCell(ageCell) },
	];
</script>

{#snippet mobileRow(i: IncidentListItem)}
	{@const a = assigneeOf(i)}
	<a
		href={hrefOf(i)}
		class="block rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
	>
		<span class="block text-sm font-medium leading-snug">{i.title}</span>
		<span class="mt-2 flex flex-wrap items-center gap-1.5">
			<IncidentStatusBadge status={i.status} size="sm" />
			<SeverityBadge kind="severity" value={i.severity} />
			<span class="text-xs font-medium">{priorityOf(i)}</span>
			{#if i.tlp}<TlpBadge tlp={i.tlp} />{/if}
			<IncidentSourceBadge source={i.source} />
		</span>
		<span class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
			{#if i.riskAccount}
				<span class="min-w-0 break-all print:hidden">Account {i.riskAccount.name}</span>
				<span class="print:hidden" aria-hidden="true">·</span>
			{/if}
			<span>{projectLabel(i)}</span>
			<span aria-hidden="true">·</span>
			<span>{a ? a.name : 'Unassigned'}</span>
			<span aria-hidden="true">·</span>
			<span>Last event <Timestamp value={incidentLastEventAt(i)} relative /></span>
		</span>
	</a>
{/snippet}

{#snippet statusCell(i: IncidentListItem)}
	<IncidentStatusBadge status={i.status} size="sm" />
{/snippet}

{#snippet severityCell(i: IncidentListItem)}
	<SeverityBadge kind="severity" value={i.severity} />
{/snippet}

{#snippet priorityCell(i: IncidentListItem)}
	<span class={i.priority ? 'font-medium' : 'text-muted-foreground'}>{priorityOf(i)}</span>
{/snippet}

{#snippet tlpCell(i: IncidentListItem)}
	{#if i.tlp}
		<TlpBadge tlp={i.tlp} />
	{:else}
		<span class="text-muted-foreground" title="TLP not set"><span aria-hidden="true">-</span><span class="sr-only">Not set</span></span>
	{/if}
{/snippet}

{#snippet titleCell(i: IncidentListItem)}
	<a
		href={hrefOf(i)}
		class="block truncate rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
	>{i.title}</a>
	{#if i.riskAccount}
		<p class="truncate text-xs print:hidden">
			Account
			{#if i.riskAccount.path}
				<a class="text-primary-text hover:underline" href={i.riskAccount.path}>{i.riskAccount.name}</a>
			{:else}
				{i.riskAccount.name}
			{/if}
		</p>
	{/if}
	<p class="truncate text-xs text-muted-foreground">
		<span>{sourceOf(i)}</span><span aria-hidden="true">{' · '}</span><span>{projectLabel(i)}</span>
	</p>
{/snippet}

{#snippet assigneeCell(i: IncidentListItem)}
	{@const a = assigneeOf(i)}
	{#if a}
		<span class="inline-flex items-center gap-2">
			<Avatar name={a.name} email={a.email} size="sm" />
			<span class="truncate max-w-[9rem]">{a.name}</span>
		</span>
	{:else}
		<span class="text-muted-foreground" title="Unassigned"><span aria-hidden="true">-</span><span class="sr-only">Unassigned</span></span>
	{/if}
{/snippet}

{#snippet ageCell(i: IncidentListItem)}
	<Timestamp value={i.createdAt} relative />
{/snippet}

{#snippet lastEventCell(i: IncidentListItem)}
	<Timestamp value={incidentLastEventAt(i)} relative />
{/snippet}

<ListPanel label="Incidents" count={total} noun={['incident', 'incidents']} {loading}>
	<DataTable
		{columns}
		rows={incidents}
		rowKey={(i: IncidentListItem) => i.id}
		rowHref={hrefOf}
		{loading}
		selectable
		bind:selected
		bind:sort={() => tableSort, setSort}
		{empty}
		mobileRow={asCell(mobileRow)}
		mobileSkeletonClass="h-28"
		rowLabel={(i: IncidentListItem) => i.title}
	/>
	{#snippet footer()}<Pagination {page} {pageSize} {total} {onPageChange} />{/snippet}
</ListPanel>
