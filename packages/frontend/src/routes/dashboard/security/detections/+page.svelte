<script lang="ts">
	import { untrack, onDestroy, type Snippet } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import type { DetectionGroup, IncidentListItem } from '@logtide/shared';
	import { currentOrganization } from '$lib/stores/organization';
	import { scopeStore, readScopeFromUrl } from '$lib/stores/scope';
	import { siemStore, lastSseEvent } from '$lib/stores/siem';
	import { layoutStore } from '$lib/stores/layout';
	import { projectsAPI } from '$lib/api/projects';
	import { detectionsAPI, DetectionApiError } from '$lib/api/detections';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ScopeBar from '$lib/components/app/ScopeBar.svelte';
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import { Button } from '$lib/components/ui/button';
	import DetectionFilters from '$lib/components/siem/detections/DetectionFilters.svelte';
	import GroupSheet from '$lib/components/siem/detections/GroupSheet.svelte';
	import SelectionActions from '$lib/components/siem/detections/SelectionActions.svelte';
	import {
		count,
		detectionsHref,
		ENTITY_LABEL,
		entityText,
		groupKey,
		groupRef,
		hasFilters,
		MAX_SELECTED_ROWS,
		PAGE_SIZE,
		parseFilters,
		periodOf,
		rowEnd,
		serializeFilters,
		type DetectionFilterState,
	} from '$lib/components/siem/detections/detections-model';

	const PRESETS = ['24h', '7d', '30d'] as const;

	let maxWidthClass = $state('max-w-7xl');
	let containerPadding = $state('px-4 py-6');
	$effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
	$effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

	const orgId = $derived($currentOrganization?.id ?? null);
	const filters = $derived(parseFilters(page.url));
	const projectIds = $derived(readScopeFromUrl(page.url).projectIds ?? $scopeStore.projectIds);

	let projects = $state<{ id: string; name: string }[]>([]);
	let rows = $state<DetectionGroup[]>([]);
	let total = $state(0);
	let loading = $state(true);
	let error = $state('');
	let denied = $state(false);
	/** Detections arrived after the list was read: the analyst decides when to see them. */
	let stale = $state(false);
	let reloads = $state(0);
	let selected = $state<string[]>([]);
	/** The rows behind the selected keys, also those of other pages. */
	let held = $state.raw(new Map<string, DetectionGroup>());
	let action = $state<'create' | 'add' | null>(null);
	/** Rows of the dialog open now: those selected, or the one of the detail sheet. */
	let targets = $state.raw<DetectionGroup[]>([]);
	let open = $state<DetectionGroup | null>(null);

	// Everything that changes which detections the list is about. The page number
	// is not in it: pages are read from the same period, so they do not shift.
	const scopeKey = $derived(
		JSON.stringify([orgId, projectIds, $scopeStore.range, { ...filters, page: 0 }])
	);
	let periodKey = '';
	let period: { from: string; to?: string } = { from: '' };
	let seq = 0;
	let selectionKey = '';

	async function load(silent = false) {
		const org = orgId;
		if (!org) return;
		const mine = ++seq;
		const key = `${scopeKey}|${reloads}`;
		if (key !== periodKey) {
			periodKey = key;
			period = periodOf($scopeStore.range, new Date());
			stale = false;
		}
		if (!silent) loading = true;
		error = '';
		denied = false;
		const f = filters;
		try {
			const result = await detectionsAPI.groups({
				organizationId: org,
				projectIds,
				ruleIds: f.ruleId ? [f.ruleId] : undefined,
				sources: f.source,
				test: f.test,
				severity: f.severity,
				category: f.category,
				service: f.service,
				entityType: f.entity?.type,
				entityValue: f.entity?.value,
				withoutIncident: f.withoutIncident,
				...period,
				limit: PAGE_SIZE,
				offset: (f.page - 1) * PAGE_SIZE,
			});
			if (mine !== seq) return;
			// A shared link can carry a page past the end.
			const last = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
			if (f.page > last) {
				update({ page: last });
				return;
			}
			// Later pages and silent reads stop at the newest detection seen. It is the
			// server's clock: the one of the browser could hide the latest ones.
			if (f.page === 1 && !period.to && result.groups.length > 0) {
				period = { ...period, to: rowEnd(result.groups[0]) };
			}
			rows = result.groups;
			total = result.total;
			refreshHeld(result.groups);
		} catch (e) {
			if (mine !== seq) return;
			denied = e instanceof DetectionApiError && e.status === 403;
			error = e instanceof Error ? e.message : 'Could not load the detections';
			rows = [];
			total = 0;
		} finally {
			if (mine === seq) loading = false;
		}
	}

	/** A selected row on screen acts on what the screen says. */
	function refreshHeld(groups: DetectionGroup[]) {
		const next = new Map(held);
		for (const g of groups) {
			const key = groupKey(g);
			if (next.has(key)) next.set(key, g);
		}
		held = next;
	}

	$effect(() => {
		void scopeKey;
		void filters.page;
		untrack(() => {
			const key = scopeKey;
			// Another question, another selection.
			if (key !== selectionKey) {
				selectionKey = key;
				clearSelection();
				open = null;
			}
			void load();
		});
	});

	// Keep the rows of what gets selected.
	$effect(() => {
		const keys = selected;
		untrack(() => {
			const next = new Map<string, DetectionGroup>();
			for (const key of keys) {
				const row = held.get(key) ?? rows.find((r) => groupKey(r) === key);
				if (row) next.set(key, row);
			}
			held = next;
		});
	});

	function clearSelection() {
		selected = [];
		held = new Map();
	}

	function reload(): Promise<void> {
		reloads += 1;
		return load(true);
	}

	$effect(() => {
		const org = orgId;
		if (!org) return;
		untrack(() => {
			projects = [];
			projectsAPI
				.getProjects(org)
				.then((r) => {
					if (orgId === org) projects = r.projects.map((p) => ({ id: p.id, name: p.name }));
				})
				.catch(() => {});
			siemStore.setIncidentMatcher(() => false);
			void siemStore.startRealtimeUpdates(org);
		});
	});
	onDestroy(() => {
		siemStore.setIncidentMatcher(null);
		siemStore.stopRealtimeUpdates();
	});

	// The list never changes by itself: it only says that there is something new.
	let seenEvent: unknown = null;
	$effect(() => {
		const event = $lastSseEvent;
		if (!event || event === seenEvent) return;
		seenEvent = event;
		if (event.type === 'detection_created' && untrack(() => !filters.test) && untrack(() => $scopeStore.range.kind) === 'preset') stale = true;
	});

	// An interval is the analyst's choice, and waits while they work on something.
	const autoRefresh = createAutoRefresh({
		key: 'detections',
		onRefresh: reload,
		disabled: () => !orgId || selected.length > 0 || open !== null || action !== null,
	});

	function update(patch: Partial<DetectionFilterState>) {
		const next = { ...filters, ...patch };
		if (!('page' in patch)) next.page = 1;
		void goto(serializeFilters(next, page.url), { replaceState: true, keepFocus: true, noScroll: true });
	}

	function reset() {
		update({
			ruleId: undefined,
			service: undefined,
			entity: undefined,
			source: [],
			test: false,
			severity: [],
			category: [],
			withoutIncident: false,
		});
	}

	function start(next: 'create' | 'add', from: DetectionGroup[]) {
		targets = from;
		open = null;
		action = next;
	}

	function done(incident: IncidentListItem, what: 'create' | 'add') {
		clearSelection();
		if (what === 'create') void goto(`/dashboard/incidents/${incident.id}`);
		else void reload();
	}

	const selectedRows = $derived([...held.values()]);
	const selectedDetections = $derived(selectedRows.reduce((sum, g) => sum + g.count, 0));
	const tooMany = $derived(selected.length > MAX_SELECTED_ROWS);
	const projectName = (id: string | null) =>
		id ? (projects.find((p) => p.id === id)?.name ?? 'Unknown project') : 'No project';

	const asCell = (s: unknown) => s as Snippet<[DetectionGroup]>;
	const asEmpty = (s: unknown) => s as Snippet;
	const allColumns: DataTableColumn<DetectionGroup>[] = [
		{ key: 'severity', header: 'Severity', cell: asCell(severityCell) },
		{ key: 'rule', header: 'Rule', class: 'min-w-[14rem]', cell: asCell(ruleCell) },
		{ key: 'entity', header: 'Entity', cell: asCell(entityCell) },
		{ key: 'service', header: 'Service', cell: asCell(serviceCell) },
		{ key: 'count', header: 'Count', class: 'text-right tabular-nums', cell: asCell(countCell) },
		{ key: 'last', header: 'Last seen', class: 'whitespace-nowrap', cell: asCell(lastCell) },
		{ key: 'incident', header: 'Incident', class: 'whitespace-nowrap', cell: asCell(incidentCell) },
	];
	// A test detection is in no incident.
	const columns = $derived(filters.test ? allColumns.filter((c) => c.key !== 'incident') : allColumns);
</script>

{#snippet testBadge()}
	<span class="ml-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">Test</span>
{/snippet}

{#snippet severityCell(g: DetectionGroup)}
	<SeverityBadge kind="severity" value={g.severity} />
{/snippet}

{#snippet ruleCell(g: DetectionGroup)}
	<button
		type="button"
		class="max-w-[24rem] break-words rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		onclick={() => (open = g)}
	>
		{g.ruleTitle}
	</button>
	{#if filters.test}{@render testBadge()}{/if}
	<span class="block text-xs text-muted-foreground">{projectName(g.projectId)}</span>
{/snippet}

{#snippet entityCell(g: DetectionGroup)}
	{#if g.entity && g.entity.type !== 'service'}
		<a
			class="block max-w-[14rem] truncate hover:underline"
			href={detectionsHref({ entity: g.entity, test: filters.test })}
			title={g.entity.value}
		>
			<span class="text-xs text-muted-foreground">{ENTITY_LABEL[g.entity.type]}</span>
			<span class="font-mono text-xs">{entityText(g.entity.value)}</span>
		</a>
	{:else}
		<span class="text-muted-foreground">None found</span>
	{/if}
{/snippet}

{#snippet serviceCell(g: DetectionGroup)}
	<a class="block max-w-[12rem] truncate font-mono text-xs hover:underline" href={detectionsHref({ service: g.service, test: filters.test })} title={g.service}>
		{g.service}
	</a>
{/snippet}

{#snippet countCell(g: DetectionGroup)}
	{g.count.toLocaleString('en-US')}
{/snippet}

{#snippet lastCell(g: DetectionGroup)}
	<Timestamp value={g.to} precision="second" />
{/snippet}

{#snippet incidentCell(g: DetectionGroup)}
	{#if g.incidentId}
		<a class="text-primary-text hover:underline" href="/dashboard/incidents/{g.incidentId}">Open incident</a>
	{:else}
		<span class="text-muted-foreground">None</span>
	{/if}
{/snippet}

{#snippet mobileRow(g: DetectionGroup)}
	<button type="button" class="block w-full text-left" onclick={() => (open = g)}>
		<span class="block break-words text-sm font-medium">{g.ruleTitle}</span>
		<span class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
			{#if filters.test}{@render testBadge()}{/if}
			<SeverityBadge kind="severity" value={g.severity} />
			<span>{count(g.count, 'detection')}</span>
			<span class="break-all font-mono">{g.service}</span>
			{#if g.entity && g.entity.type !== 'service'}
				<span class="break-all font-mono">{entityText(g.entity.value)}</span>
			{/if}
			<span><Timestamp value={g.to} relative /></span>
			{#if g.incidentId}<span>In an incident</span>{/if}
		</span>
	</button>
{/snippet}

{#snippet empty()}
	{#if filters.test && !hasFilters({ ...filters, test: false })}
		<div class="space-y-3 py-6">
			<p class="font-medium text-foreground">No test detections in this period</p>
			<p class="mx-auto max-w-md text-sm">Matches of rules and detectors in the Test state appear here.</p>
			<Button variant="outline" size="sm" onclick={reset}>Back to all detections</Button>
		</div>
	{:else if hasFilters(filters)}
		<div class="space-y-3 py-6">
			<p class="font-medium text-foreground">No detections match these filters</p>
			<Button variant="outline" size="sm" onclick={reset}>Clear filters</Button>
		</div>
	{:else}
		<div class="space-y-3 py-6">
			<p class="font-medium text-foreground">No detections in this period</p>
			<p class="mx-auto max-w-md text-sm">Detections appear here when an enabled detection rule matches a log.</p>
			<Button variant="outline" size="sm" href="/dashboard/security/rules">Open detection rules</Button>
		</div>
	{/if}
{/snippet}

<svelte:head>
	<title>Detections - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
	<PageHeader title="Detections" description="Every match of your detection rules. Identical ones share a row.">
		{#snippet actions()}
			<ScopeBar mode="multi" {projects} presets={[...PRESETS]} hideZoneOnMobile />
			<RefreshControl refresh={autoRefresh} busy={loading} />
		{/snippet}
	</PageHeader>

	{#if denied}
		<EmptyState
			variant="error"
			title="You cannot see these detections"
			description="Ask an owner or admin of the organization for access."
		/>
	{:else if orgId}
		<div class="space-y-3">
			<DetectionFilters organizationId={orgId} {filters} onChange={update} onReset={reset} />

			{#if filters.test}
				<p class="rounded-md border border-dashed bg-muted/50 px-3 py-2 text-sm" role="note">
					<strong class="font-semibold">Test detections.</strong> Matches of rules and detectors in test. They open no
					incident, notify nobody and are not counted anywhere else.
				</p>
			{/if}

			<!-- One line of fixed height: what it says changes without moving the list. -->
			<div class="flex min-h-9 flex-wrap items-center gap-2 text-sm">
				<div class="flex flex-wrap items-center gap-2" role="status">
					{#if selected.length > 0}
						<span class="font-medium">
							{count(selected.length, 'row')} selected, {count(selectedDetections, 'detection')}
						</span>
						{#if tooMany}
							<span class="text-destructive-text">Select at most {MAX_SELECTED_ROWS} rows</span>
						{/if}
					{/if}
					{#if stale}<span class="text-muted-foreground">New detections have arrived</span>{/if}
				</div>
				{#if selected.length > 0}
					<Button size="sm" disabled={tooMany} onclick={() => start('create', selectedRows)}>Create incident</Button>
					<Button size="sm" variant="outline" disabled={tooMany} onclick={() => start('add', selectedRows)}>
						Add to incident
					</Button>
					<Button size="sm" variant="ghost" onclick={clearSelection}>Clear selection</Button>
				{/if}
				{#if stale}
					<Button size="sm" variant="outline" onclick={reload}>Show them</Button>
				{/if}
			</div>

			{#if error && !loading}
				<EmptyState variant="error" title="Could not load the detections" description={error}>
					{#snippet actions()}
						<Button variant="outline" size="sm" onclick={() => load()}>Retry</Button>
					{/snippet}
				</EmptyState>
			{:else}
				<DataTable
					{columns}
					{rows}
					rowKey={groupKey}
					{loading}
					selectable={!filters.test}
					bind:selected
					empty={asEmpty(empty)}
					mobileRow={asCell(mobileRow)}
					rowLabel={(g: DetectionGroup) => `${g.ruleTitle}, ${g.service}`}
					onRowClick={(g: DetectionGroup) => (open = g)}
				/>
				<Pagination page={filters.page} pageSize={PAGE_SIZE} {total} onPageChange={(p) => update({ page: p })} />
			{/if}
		</div>

		<GroupSheet group={open} organizationId={orgId} test={filters.test} onClose={() => (open = null)} onAction={(a, g) => start(a, [g])} />
		<SelectionActions
			bind:action
			organizationId={orgId}
			selection={{ detectionGroups: targets.map(groupRef) }}
			onDone={done}
		/>
	{/if}
</div>
