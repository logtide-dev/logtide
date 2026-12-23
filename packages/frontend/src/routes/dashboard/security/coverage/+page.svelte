<script lang="ts">
	import { browser } from '$app/environment';
	import { onDestroy, untrack } from 'svelte';
	import { page } from '$app/state';
	import { afterNavigate, goto } from '$app/navigation';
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
	import { Skeleton } from '$lib/components/ui/skeleton';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import Grid3x3 from '@lucide/svelte/icons/grid-3x3';
	import Download from '@lucide/svelte/icons/download';
	import CoverageHeadline from '$lib/components/siem/coverage/CoverageHeadline.svelte';
	import NextSteps from '$lib/components/siem/coverage/NextSteps.svelte';
	import TacticList from '$lib/components/siem/coverage/TacticList.svelte';
	import ChooseRulesDialog from '$lib/components/siem/coverage/ChooseRulesDialog.svelte';
	import PromoteRulesDialog from '$lib/components/siem/rules/PromoteRulesDialog.svelte';
	import MappingDialog from '$lib/components/siem/log-sources/MappingDialog.svelte';
	import DetectionPackDialog from '$lib/components/DetectionPackDialog.svelte';
	import { sigmaAPI } from '$lib/api/sigma';
	import { coverageSteps, readyTechniques, type CoverageStep } from '$lib/components/siem/coverage/coverage-steps';
	import { loadStepFacts, type LoadedFacts } from '$lib/components/siem/coverage/step-facts';
	import { importIntoTest } from '$lib/components/siem/coverage/sigmahq-import';
	import ScopeDialog from '$lib/components/siem/coverage/ScopeDialog.svelte';
	import CoverageMatrix from '$lib/components/siem/coverage/CoverageMatrix.svelte';
	import TechniqueDialog from '$lib/components/siem/coverage/TechniqueDialog.svelte';
	import {
		COVERAGE_STATES,
		STATE_STYLE,
		filterTechniques,
		onlySubtechniquesMatch,
		rulesById,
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
	let stateFilter = $state<CoverageState | ''>('');
	let platformFilter = $state('');
	let textFilter = $state('');
	let externalOnly = $state(false);
	readFilters(page.url);
	/** The matrix has an address of its own. */
	const matrix = $derived(page.url.searchParams.get('view') === 'matrix');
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
	const columns = $derived(coverage ? tacticColumns(coverage.techniques, shown) : []);
	const rules = $derived(rulesById(coverage?.rules ?? []));

	let loaded = $state.raw<LoadedFacts | null>(null);
	let factsSequence = 0;
	let factsFor = '';
	const scopeKey = $derived(`${$currentOrganization?.id}:${projectId ?? ''}`);
	/** The scope the coverage on screen belongs to. */
	let coverageFor = $state('');
	const steps = $derived(coverage && loaded ? coverageSteps(coverage, loaded.facts) : null);
	const ready = $derived(readyTechniques(steps ?? []));

	async function loadFacts() {
		const org = $currentOrganization;
		if (!org || !coverage) return;
		const current = ++factsSequence;
		const result = await loadStepFacts(coverage, { organizationId: org.id, projectId, canManage });
		if (current === factsSequence) loaded = result;
	}

	// The period changes the detections, not what is worth doing: asked once for each project.
	$effect(() => {
		if (!coverage || matrix || coverageFor !== scopeKey || factsFor === scopeKey) return;
		factsFor = scopeKey;
		untrack(loadFacts);
	});

	function readFilters(url: URL) {
		const params = url.searchParams;
		const state = params.get('state') as CoverageState;
		const platform = params.get('platform') ?? '';
		stateFilter = COVERAGE_STATES.includes(state) ? state : '';
		platformFilter = ATTACK_PLATFORMS.includes(platform) ? platform : '';
		textFilter = params.get('q') ?? '';
		externalOnly = params.get('external') === 'true';
	}

	/** This page with the filters of now, and all else its address says. */
	function address(toMatrix = matrix): string {
		const params = new URLSearchParams(page.url.searchParams);
		const set = (key: string, value: string) => (value ? params.set(key, value) : params.delete(key));
		set('q', textFilter.trim());
		set('state', stateFilter);
		set('platform', platformFilter);
		set('external', externalOnly ? 'true' : '');
		set('view', toMatrix ? 'matrix' : '');
		const query = params.toString();
		return query ? `?${query}` : page.url.pathname;
	}

	let written = page.url.search;
	let writing: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(writing));
	$effect(() => {
		void filter;
		clearTimeout(writing);
		writing = setTimeout(() => {
			const next = address();
			const search = next.startsWith('?') ? next : '';
			if (new URLSearchParams(search).toString() === page.url.searchParams.toString()) return;
			written = search;
			goto(next, { replaceState: true, keepFocus: true, noScroll: true });
		}, 300);
	});
	// Back, forward and links bring their own filters.
	afterNavigate(({ to }) => {
		if (!to || to.url.search === written) return;
		written = to.url.search;
		readFilters(to.url);
	});

	async function load() {
		const org = $currentOrganization;
		if (!org) return;
		const current = ++sequence;
		const key = scopeKey;
		loading = true;
		error = '';
		try {
			const result = await getCoverage({ organizationId: org.id, projectId, window: timeWindow });
			if (current !== sequence) return;
			coverage = result;
			coverageFor = key;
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
			if (factsFor !== scopeKey) {
				factsSequence++;
				factsFor = '';
				loaded = null;
			}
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

	/** What was chosen, kept while its dialog closes. */
	let step = $state.raw<CoverageStep | null>(null);
	let dialog = $state<CoverageStep['kind'] | null>(null);
	const act = (next: CoverageStep) => {
		step = next;
		dialog = next.kind;
	};
	const closed = (open: boolean) => {
		if (!open) dialog = null;
	};

	/** After a step: what is covered, and what is worth doing now. */
	async function done() {
		await load();
		await loadFacts();
	}

	const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'rule' : 'rules'}`;

	/** Moves rules and offers the way back. */
	async function move(ids: string[], state: 'production' | 'test', back: 'test' | 'off') {
		const org = $currentOrganization;
		if (!org) return;
		const { affected } = await sigmaAPI.bulk(org.id, ids, 'set_state', state);
		toastStore.successWithAction(
			`${count(affected)} moved to ${state}`,
			{
				label: 'Undo',
				onClick: async () => {
					try {
						await sigmaAPI.bulk(org.id, ids, 'set_state', back);
						toastStore.success(`${count(affected)} put back`);
					} catch (e) {
						toastStore.error(e instanceof Error ? e.message : 'Could not undo');
					}
					await done();
				},
			},
			10_000,
		);
		void done();
	}

	async function promote() {
		if (step?.kind !== 'promote') return;
		try {
			await move(step.ruleIds, 'production', 'test');
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not move the rules');
			throw e;
		}
	}

	async function startRules(keys: string[]) {
		const org = $currentOrganization;
		if (!org) return;
		if (step?.kind === 'turn_on') return move(keys, 'test', 'off');
		const result = await importIntoTest(org.id, keys);
		toastStore[result.tone](result.text);
		void done();
	}
</script>

<svelte:head>
	<title>ATT&CK coverage - LogTide</title>
</svelte:head>

{#snippet filters()}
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
{/snippet}

{#snippet noMatch()}
	<EmptyState variant="no-results" title="No technique matches these filters" description="Try a different search or remove a filter">
		{#snippet actions()}<Button size="sm" variant="outline" onclick={clearFilters}>Clear filters</Button>{/snippet}
	</EmptyState>
{/snippet}

{#snippet failure()}
	<EmptyState variant="error" title="Could not load the coverage" description={error}>
		{#snippet actions()}<Button size="sm" variant="outline" onclick={load}>Retry</Button>{/snippet}
	</EmptyState>
{/snippet}

<div class="container mx-auto {containerPadding} {matrix ? 'max-w-none' : maxWidthClass}">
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
		{#if matrix}
			<Button href={address(false)} variant="ghost" size="sm" class="-ml-2 max-md:h-11">
				<ArrowLeft aria-hidden="true" />
				Back to the list by tactic
			</Button>
			{@render filters()}
			<ListPanel
				label="ATT&CK matrix"
				title={coverage && !error
					? `${coverage.summary.covered.toLocaleString('en-US')} of ${coverage.summary.total.toLocaleString('en-US')} techniques covered`
					: 'ATT&CK matrix'}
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
				{/snippet}
				{#if error}
					{@render failure()}
				{:else if !coverage}
					<div aria-busy="true"><Skeleton class="w-full" height="75vh" /></div>
				{:else if filtered && shown.length === 0}
					{@render noMatch()}
				{:else}
					<div aria-busy={loading}>
						<CoverageMatrix {columns} {rules} onSelect={(t) => (selected = t)} unfolded={(t) => filtered && onlySubtechniquesMatch(t, filter)} />
					</div>
				{/if}
			</ListPanel>
		{:else if error}
			<ListPanel label="ATT&CK coverage" title="ATT&CK coverage">{@render failure()}</ListPanel>
		{:else}
			<CoverageHeadline {coverage} onScope={() => (editingScope = true)} />
			<NextSteps
				{steps}
				{canManage}
				partial={loaded?.partial ?? false}
				onRetry={() => {
					loaded = null;
					void loadFacts();
				}}
				onAct={act}
			/>
			{@render filters()}
			<ListPanel
				label="Where the gaps are"
				title="Where the gaps are"
				note={filtered && coverage ? `${shown.length.toLocaleString('en-US')} of ${coverage.techniques.length.toLocaleString('en-US')} techniques match` : 'In the order of an attack'}
			>
				{#snippet controls()}
					<Button href={address(true)} variant="outline" size="sm" class="max-md:h-11">
						<Grid3x3 aria-hidden="true" />
						Open the matrix
					</Button>
				{/snippet}
				{#if !coverage}
					<div class="space-y-2" aria-busy="true">
						{#each { length: 13 } as _, row (row)}<Skeleton class="w-full" height="3rem" />{/each}
					</div>
				{:else if filtered && shown.length === 0}
					{@render noMatch()}
				{:else}
					<div aria-busy={loading}>
						<TacticList
							columns={filtered ? columns.filter((c) => c.techniques.length > 0) : columns}
							{rules}
							{ready}
							{filter}
							{filtered}
							onSelect={(t) => (selected = t)}
						/>
					</div>
				{/if}
			</ListPanel>
		{/if}

		{#if coverage}
			<div class="space-y-1 text-xs text-muted-foreground">
				{#if coverage.unknown.length}
					<p>Not in ATT&CK {ATTACK_VERSION}, so not counted here: {coverage.unknown.map((u) => u.id).join(', ')}</p>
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
		<PromoteRulesDialog
			bind:open={() => dialog === 'promote', closed}
			organizationId={$currentOrganization.id}
			ids={step?.kind === 'promote' ? step.ruleIds : []}
			onConfirm={promote}
		/>
		<ChooseRulesDialog
			bind:open={() => dialog === 'turn_on' || dialog === 'sigmahq', closed}
			title={step?.title ?? ''}
			rules={step?.kind === 'turn_on' || step?.kind === 'sigmahq' ? step.rules : []}
			verb={step?.kind === 'turn_on' ? 'Start' : 'Add'}
			onConfirm={startRules}
		/>
		<DetectionPackDialog
			bind:open={() => dialog === 'pack', closed}
			pack={step?.kind === 'pack' ? step.pack : null}
			organizationId={$currentOrganization.id}
			{canManage}
			onSuccess={done}
		/>
		<MappingDialog
			bind:open={() => dialog === 'source', closed}
			organizationId={$currentOrganization.id}
			{projects}
			suggestion={step?.kind === 'source' ? step.suggestion : null}
			onSaved={() => {
				toastStore.success('Confirmed. Your rules are being compared with these logs, which can take a few minutes.');
				void done();
			}}
		/>
	{/if}
</div>
