<script lang="ts">
	import { browser } from '$app/environment';
	import { untrack, type Snippet } from 'svelte';
	import {
		ATTACK_NOTICE,
		ATTACK_PLATFORMS,
		ATTACK_VERSION,
		type CoverageResponse,
		type CoverageState,
		type Project,
		type TechniqueCoverage,
	} from '@logtide/shared';
	import { currentOrganization } from '$lib/stores/organization';
	import { scopeStore } from '$lib/stores/scope';
	import { layoutStore } from '$lib/stores/layout';
	import { projectsAPI } from '$lib/api/projects';
	import { getCoverage, getNavigatorLayer } from '$lib/api/siem';
	import { toSecurityWindow } from '$lib/utils/security-window';
	import { toastStore } from '$lib/stores/toast';
	import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ScopeBar from '$lib/components/app/ScopeBar.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import { SelectField } from '$lib/components/ui/select';
	import { Switch } from '$lib/components/ui/switch';
	import { Label } from '$lib/components/ui/label';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import ListFilters from '$lib/components/app/ListFilters.svelte';
	import ListSearch from '$lib/components/app/ListSearch.svelte';
	import MoreFilters from '$lib/components/app/MoreFilters.svelte';
	import FilterChips from '$lib/components/app/FilterChips.svelte';
	import FilterChoices from '$lib/components/app/FilterChoices.svelte';
	import type { FilterChip } from '$lib/components/app/filter-chips';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import SegmentedControl from '$lib/components/siem/shared/SegmentedControl.svelte';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import Download from '@lucide/svelte/icons/download';
	import CoverageSummary from '$lib/components/siem/coverage/CoverageSummary.svelte';
	import ScopeDialog from '$lib/components/siem/coverage/ScopeDialog.svelte';
	import ExternalMark from '$lib/components/siem/coverage/ExternalMark.svelte';
	import CoverageMatrix from '$lib/components/siem/coverage/CoverageMatrix.svelte';
	import TechniqueDialog from '$lib/components/siem/coverage/TechniqueDialog.svelte';
	import {
		COVERAGE_STATES,
		STATE_STYLE,
		filterTechniques,
		listRows,
		onlySubtechniquesMatch,
		tacticColumns,
	} from '$lib/components/siem/coverage/coverage-model';

	let maxWidthClass = $state('max-w-7xl');
	let containerPadding = $state('px-4 py-6');
	$effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
	$effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

	let projects = $state<Project[]>([]);
	let coverage = $state<CoverageResponse | null>(null);
	let loading = $state(false);
	let error = $state('');
	let selected = $state<TechniqueCoverage | null>(null);
	let view = $state<'matrix' | 'list'>('matrix');
	let stateFilter = $state<CoverageState | ''>('');
	let platformFilter = $state('');
	let textFilter = $state('');
	let externalOnly = $state(false);
	let sequence = 0;
	let editingScope = $state(false);
	const canManage = $derived(
		$currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
	);

	const projectId = $derived($scopeStore.projectIds.length === 1 ? $scopeStore.projectIds[0] : undefined);
	const timeWindow = $derived(toSecurityWindow($scopeStore.range));

	const filter = $derived({ state: stateFilter, platform: platformFilter, text: textFilter, external: externalOnly });
	const filtered = $derived(!!(stateFilter || platformFilter || textFilter.trim() || externalOnly));
	const shown = $derived(coverage ? filterTechniques(coverage.techniques, filter) : []);
	const rows = $derived(coverage ? listRows(coverage.techniques, filter) : []);
	const columns = $derived(coverage ? tacticColumns(coverage.techniques, shown) : []);

	async function load() {
		const org = $currentOrganization;
		if (!org) return;
		const current = ++sequence;
		loading = true;
		error = '';
		try {
			const result = await getCoverage({ organizationId: org.id, projectId, window: timeWindow });
			if (current === sequence) coverage = result;
		} catch (e) {
			if (current === sequence) error = e instanceof Error ? e.message : 'Failed to get the coverage';
		} finally {
			if (current === sequence) loading = false;
		}
	}

	/** New rules change the matrix, and the technique open in the dialog. */
	async function reloadSelected() {
		const id = selected?.id;
		await load();
		if (id && selected?.id === id && coverage) {
			const all = coverage.techniques.flatMap((t) => [t, ...t.subtechniques]);
			selected = all.find((t) => t.id === id) ?? selected;
		}
	}

	async function exportLayer() {
		const org = $currentOrganization;
		if (!org) return;
		try {
			const blob = await getNavigatorLayer({ organizationId: org.id, projectId, window: timeWindow });
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = 'logtide-attack-layer.json';
			link.click();
			URL.revokeObjectURL(url);
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Export failed');
		}
	}

	$effect(() => {
		const org = $currentOrganization;
		if (!browser || !org) return;
		untrack(async () => {
			try {
				const result = await projectsAPI.getProjects(org.id);
				if ($currentOrganization?.id === org.id) projects = result.projects;
			} catch {
				projects = [];
			}
		});
	});

	let loadedOrg = '';
	$effect(() => {
		const org = $currentOrganization;
		// Read again when the organization, the project or the range change.
		void [projectId, timeWindow];
		if (!browser || !org) return;
		untrack(() => {
			selected = null;
			// Another organization's matrix never stays on screen.
			if (org.id !== loadedOrg) coverage = null;
			loadedOrg = org.id;
			load();
		});
	});

	function clearFilters() {
		stateFilter = '';
		platformFilter = '';
		textFilter = '';
		externalOnly = false;
	}

	const chips = $derived<FilterChip[]>([
		...(textFilter.trim() ? [{ label: `Search: ${textFilter.trim()}`, onRemove: () => (textFilter = '') }] : []),
		...(stateFilter ? [{ label: `State: ${STATE_STYLE[stateFilter].label}`, onRemove: () => (stateFilter = '') }] : []),
		...(platformFilter ? [{ label: `Platform: ${platformFilter}`, onRemove: () => (platformFilter = '') }] : []),
		...(externalOnly ? [{ label: 'Seen by external sources', onRemove: () => (externalOnly = false) }] : []),
	]);

	// svelte-check sees two copies of the Snippet type.
	const asSnippet = (s: unknown) => s as Snippet;
	const snip = (s: unknown) => s as Snippet<[TechniqueCoverage]>;
	const listColumns = $derived<DataTableColumn<TechniqueCoverage>[]>([
		{ key: 'technique', header: 'Technique', class: 'w-full max-w-0 min-w-52', cell: snip(techniqueCell) },
		{ key: 'state', header: 'State', class: 'whitespace-nowrap', cell: snip(stateCell) },
		{ key: 'rules', header: 'Rules', class: 'text-right tabular-nums', cell: snip(rulesCell) },
		{ key: 'detections', header: 'Detections', class: 'text-right tabular-nums', cell: snip(detectionsCell) },
	]);
</script>

<svelte:head>
	<title>ATT&CK coverage - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
	<SecurityHeader
		section="coverage"
		description="Which attack techniques your detection rules can find."
		more={[
			{ label: 'Choose what counts', disabled: !coverage, onSelect: () => (editingScope = true) },
			{ label: 'Export for ATT&CK Navigator', icon: Download, disabled: !coverage, onSelect: exportLayer },
		]}
	>
		{#snippet scope()}<ScopeBar mode="multi" {projects} hideZoneOnMobile />{/snippet}
	</SecurityHeader>

	{#if $scopeStore.projectIds.length > 1}
		<p class="mb-4 text-sm text-muted-foreground">Showing all projects</p>
	{/if}

	<div class="space-y-4">
		<div class="space-y-2">
			<ListFilters>
				<ListSearch label="Search techniques" placeholder="Search a technique by name or ID" bind:value={textFilter} />
				<MoreFilters mainCount={(stateFilter ? 1 : 0) + (platformFilter ? 1 : 0)} count={externalOnly ? 1 : 0}>
					{#snippet main()}
						<SelectField
							aria-label="State"
							class="h-9 w-auto max-md:h-11 max-md:w-full"
							value={stateFilter}
							onValueChange={(v) => (stateFilter = v as CoverageState | '')}
							options={[{ value: '', label: 'All states' }, ...COVERAGE_STATES.map((state) => ({ value: state, label: STATE_STYLE[state].label }))]}
						/>
						<SelectField
							aria-label="Platform"
							class="h-9 w-auto max-md:h-11 max-md:w-full"
							value={platformFilter}
							onValueChange={(v) => (platformFilter = v)}
							options={[{ value: '', label: 'All platforms' }, ...ATTACK_PLATFORMS.filter((p) => p !== 'PRE').map((p) => ({ value: p, label: p }))]}
						/>
					{/snippet}
					<FilterChoices
						label="Other tools"
						heading
						options={[{ value: 'external', label: 'Seen by external sources', hint: 'It does not count as coverage' }]}
						selected={externalOnly ? ['external'] : []}
						onChange={(next) => (externalOnly = next.length > 0)}
					/>
				</MoreFilters>
			</ListFilters>
			<FilterChips {chips} onClear={clearFilters} />
		</div>

		<ListPanel
			label="ATT&CK techniques"
			title={error
				? 'ATT&CK techniques'
				: coverage
					? `Covered ${coverage.summary.covered.toLocaleString('en-US')} of ${coverage.summary.total.toLocaleString('en-US')} techniques in scope`
					: 'Loading the coverage'}
			notices={error ? undefined : asSnippet(summary)}
		>
			{#snippet controls()}
				<span class="flex items-center gap-2 max-md:min-h-11">
					<Switch
						id="only-covered"
						checked={stateFilter === 'covered'}
						onCheckedChange={(on) => (stateFilter = on ? 'covered' : '')}
					/>
					<Label for="only-covered" class="font-normal">Only covered</Label>
				</span>
				<SegmentedControl
					label="View"
					options={[
						{ value: 'matrix', label: 'Matrix' },
						{ value: 'list', label: 'List' },
					]}
					value={view}
					onChange={(next) => (view = next)}
				/>
			{/snippet}

			{#if error}
				<EmptyState variant="error" title="Could not load the coverage" description={error}>
					{#snippet actions()}
						<Button size="sm" variant="outline" onclick={load}>Retry</Button>
					{/snippet}
				</EmptyState>
			{:else if !coverage}
				<div aria-busy="true"><Skeleton class="w-full" height="75vh" /></div>
			{:else if filtered && shown.length === 0}
				<EmptyState variant="no-results" title="No technique matches these filters" description="Try a different search or remove a filter">
					{#snippet actions()}<Button size="sm" variant="outline" onclick={clearFilters}>Clear filters</Button>{/snippet}
				</EmptyState>
			{:else if view === 'matrix'}
				<div aria-busy={loading}>
					<CoverageMatrix {columns} onSelect={(t) => (selected = t)} unfolded={(t) => filtered && onlySubtechniquesMatch(t, filter)} />
				</div>
			{:else}
				<DataTable
					columns={listColumns}
					{rows}
					rowKey={(t: TechniqueCoverage) => t.id}
					mobileRow={snip(mobileRow)}
					onRowClick={(t: TechniqueCoverage) => (selected = t)}
				/>
			{/if}
		</ListPanel>

		{#if coverage}
			<div class="space-y-1 text-xs text-muted-foreground">
				{#if coverage.unknown.length}
					<p>Not in ATT&CK {ATTACK_VERSION}, so not in the matrix: {coverage.unknown.map((u) => u.id).join(', ')}</p>
				{/if}
				<p>ATT&CK {ATTACK_VERSION}. {ATTACK_NOTICE}</p>
			</div>
		{/if}
	</div>

	{#if $currentOrganization && coverage}
		<ScopeDialog
			bind:open={editingScope}
			scope={coverage.scope}
			organizationId={$currentOrganization.id}
			{canManage}
			onSaved={load}
		/>
		<TechniqueDialog
			technique={selected}
			rules={coverage.rules}
			organizationId={$currentOrganization.id}
			{projectId}
			from={coverage.from}
			to={coverage.to}
			onClose={() => (selected = null)}
			onSelect={(t) => (selected = t)}
			{canManage}
			onImported={reloadSelected}
		/>
	{/if}
</div>

{#snippet summary()}
	<!-- As tall while it loads as when it is there. -->
	<div class="min-h-20 py-1 max-md:min-h-32">
		{#if coverage}
			<CoverageSummary summary={coverage.summary} />
			<p class="mt-2 text-sm text-muted-foreground">
				Covered means at least one rule in production that can match your logs, not that you are protected.
			</p>
		{/if}
	</div>
{/snippet}

{#snippet techniqueCell(t: TechniqueCoverage)}
	<div class={t.id.includes('.') ? 'pl-5' : ''}>
		<button
			type="button"
			class="block w-full truncate rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11 max-md:whitespace-normal {t.id.includes('.') ? '' : 'font-medium'}"
			title="{t.id} {t.name}"
			onclick={() => (selected = t)}
		>
			<span class="mr-1 font-mono text-xs text-muted-foreground">{t.id}</span>
			{t.name}
		</button>
		<ExternalMark count={t.externalDetections} />
	</div>
{/snippet}
{#snippet stateCell(t: TechniqueCoverage)}
	{@const style = STATE_STYLE[t.state]}
	<span class="inline-flex items-center gap-1.5 {t.state === 'not_covered' ? 'text-muted-foreground' : ''}">
		<style.icon class="h-4 w-4 {style.mark}" aria-hidden="true" />
		{style.label}
	</span>
{/snippet}
{#snippet rulesCell(t: TechniqueCoverage)}{t.ruleCount.toLocaleString('en-US')}{/snippet}
{#snippet detectionsCell(t: TechniqueCoverage)}{t.detections.toLocaleString('en-US')}{/snippet}
{#snippet mobileRow(t: TechniqueCoverage)}
	<div class="text-sm">
		{@render techniqueCell(t)}
		<p class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
			{@render stateCell(t)}
			<span class="text-muted-foreground">{@render rulesCell(t)} rules, {@render detectionsCell(t)} detections</span>
		</p>
	</div>
{/snippet}
