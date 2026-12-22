<script lang="ts">
	import { browser } from '$app/environment';
	import { untrack } from 'svelte';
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
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ScopeBar from '$lib/components/app/ScopeBar.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Input } from '$lib/components/ui/input';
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

	const shown = $derived(
		coverage
			? filterTechniques(coverage.techniques, { state: stateFilter, platform: platformFilter, text: textFilter, external: externalOnly })
			: []
	);
	const rows = $derived(
		coverage
			? listRows(coverage.techniques, { state: stateFilter, platform: platformFilter, text: textFilter, external: externalOnly })
			: []
	);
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
</script>

<svelte:head>
	<title>ATT&CK coverage - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
	<PageHeader title="ATT&CK coverage" description="Which attack techniques your detection rules can find.">
		{#snippet actions()}
			<ScopeBar mode="multi" {projects} hideZoneOnMobile />
			<Button variant="outline" size="sm" class="h-8 max-md:h-11" disabled={!coverage} onclick={() => (editingScope = true)}>
				What counts
			</Button>
			<Button variant="outline" size="sm" class="h-8 max-md:h-11" disabled={!coverage} onclick={exportLayer}>
				<Download class="mr-1 h-4 w-4" aria-hidden="true" />
				Export for Navigator
			</Button>
		{/snippet}
	</PageHeader>

	{#if $scopeStore.projectIds.length > 1}
		<p class="mb-4 text-sm text-muted-foreground">Showing all projects</p>
	{/if}

	{#if error}
		<EmptyState variant="error" title="Could not load the coverage" description={error}>
			{#snippet actions()}
				<Button onclick={load}>Retry</Button>
			{/snippet}
		</EmptyState>
	{:else if !coverage}
		<Skeleton class="mb-4 h-24 w-full rounded-lg" />
		<Skeleton class="h-96 w-full rounded-lg" />
	{:else}
		<section class="mb-4 rounded-lg border bg-card p-4" aria-busy={loading}>
			<p class="text-lg font-semibold">
				Covered {coverage.summary.covered.toLocaleString('en-US')} of {coverage.summary.total.toLocaleString('en-US')} techniques in scope
			</p>
			<p class="mb-3 text-sm text-muted-foreground">
				Covered means at least one rule in production that can match your logs, not that you are protected.
			</p>
			<CoverageSummary summary={coverage.summary} />
		</section>

		<div class="mb-3 flex flex-wrap items-center gap-2">
			<Input type="search" class="h-9 w-56 max-md:h-11 max-md:w-full" placeholder="Name or ID" aria-label="Search techniques" bind:value={textFilter} />
			<select class="h-9 rounded-md border border-input bg-background px-2 text-sm max-md:h-11" aria-label="State" bind:value={stateFilter}>
				<option value="">All states</option>
				{#each COVERAGE_STATES as state (state)}
					<option value={state}>{STATE_STYLE[state].label}</option>
				{/each}
			</select>
			<select class="h-9 rounded-md border border-input bg-background px-2 text-sm max-md:h-11" aria-label="Platform" bind:value={platformFilter}>
				<option value="">All platforms</option>
				{#each ATTACK_PLATFORMS.filter((p) => p !== 'PRE') as platform (platform)}
					<option value={platform}>{platform}</option>
				{/each}
			</select>
			<label class="flex items-center gap-2 text-sm max-md:min-h-11">
				<input type="checkbox" bind:checked={externalOnly} />
				Seen by external sources
			</label>
			<div class="ml-auto flex gap-1" role="group" aria-label="View">
				<Button variant={view === 'matrix' ? 'default' : 'outline'} size="sm" class="max-md:h-11" aria-pressed={view === 'matrix'} onclick={() => (view = 'matrix')}>Matrix</Button>
				<Button variant={view === 'list' ? 'default' : 'outline'} size="sm" class="max-md:h-11" aria-pressed={view === 'list'} onclick={() => (view = 'list')}>List</Button>
			</div>
		</div>

		{#if view === 'matrix'}
			<CoverageMatrix {columns} onSelect={(t) => (selected = t)} />
		{:else}
			<div class="overflow-x-auto rounded-lg border bg-card">
				<table class="w-full text-sm">
					<caption class="sr-only">Techniques and their coverage</caption>
					<thead>
						<tr class="border-b text-left">
							<th scope="col" class="px-3 py-2">Technique</th>
							<th scope="col" class="px-3 py-2">State</th>
							<th scope="col" class="px-3 py-2 text-right">Rules</th>
							<th scope="col" class="px-3 py-2 text-right">Detections</th>
						</tr>
					</thead>
					<tbody>
						{#each rows as t (t.id)}
							{@const style = STATE_STYLE[t.state]}
							<tr class="border-b last:border-0">
								<th scope="row" class="px-3 py-2 text-left font-normal {t.id.includes('.') ? 'pl-8' : ''}">
									<button type="button" class="text-left hover:underline max-md:min-h-11" onclick={() => (selected = t)}>
										{t.id} {t.name}
									</button>
									<ExternalMark count={t.externalDetections} />
								</th>
								<td class="px-3 py-2">
									<span class="inline-flex items-center gap-1.5">
										<style.icon class="h-4 w-4 {style.mark}" aria-hidden="true" />
										{style.label}
									</span>
								</td>
								<td class="px-3 py-2 text-right tabular-nums">{t.ruleCount.toLocaleString('en-US')}</td>
								<td class="px-3 py-2 text-right tabular-nums">{t.detections.toLocaleString('en-US')}</td>
							</tr>
						{:else}
							<tr><td colspan="4" class="px-3 py-6 text-center text-muted-foreground">Nothing matches the filters</td></tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}

		{#if coverage.unknown.length}
			<p class="mt-4 text-sm text-muted-foreground">
				Not in ATT&CK {ATTACK_VERSION}, so not in the matrix: {coverage.unknown.map((u) => u.id).join(', ')}
			</p>
		{/if}
		<p class="mt-4 text-xs text-muted-foreground">ATT&CK {ATTACK_VERSION}. {ATTACK_NOTICE}</p>
	{/if}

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
