<script lang="ts">
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import { browser } from '$app/environment';
	import { goto } from '$app/navigation';
	import { untrack } from 'svelte';
	import { onDestroy } from 'svelte';
	import type { Project } from '@logtide/shared';
	import { currentOrganization } from '$lib/stores/organization';
	import { scopeStore } from '$lib/stores/scope';
	import {
		siemStore,
		dashboardStats,
		dashboardLoading,
		dashboardError,
		sseStatus,
		lastSseEvent,
	} from '$lib/stores/siem';
	import {
		getRecentDetections,
		type DetectionEvent,
		type TopThreat,
		type AffectedService,
		getCoverage,
	} from '$lib/api/siem';
	import { projectsAPI } from '$lib/api/projects';
	import { layoutStore } from '$lib/stores/layout';
	import { stateTone } from '$lib/utils/severity';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ScopeBar from '$lib/components/app/ScopeBar.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import StatsBar from '$lib/components/siem/dashboard/StatsBar.svelte';
	import TimelineWidget from '$lib/components/siem/dashboard/TimelineWidget.svelte';
	import RecentEventsTable from '$lib/components/siem/dashboard/RecentEventsTable.svelte';
	import TopThreatsCompact from '$lib/components/siem/dashboard/TopThreatsCompact.svelte';
	import AffectedServicesCompact from '$lib/components/siem/dashboard/AffectedServicesCompact.svelte';
	import SeverityChart from '$lib/components/siem/dashboard/SeverityChart.svelte';
	import CoverageCard from '$lib/components/siem/dashboard/CoverageCard.svelte';
	import DetectionPacksGalleryDialog from '$lib/components/DetectionPacksGalleryDialog.svelte';
	import Radio from '@lucide/svelte/icons/radio';
	import { incidentsLink, detectionLink } from '$lib/components/siem/shared/security-links';
	import { toSecurityWindow, windowBounds, windowSpanMs } from '$lib/utils/security-window';
	import type { CoverageSummary } from '@logtide/shared';

	let maxWidthClass = $state('max-w-7xl');
	let containerPadding = $state('px-4 py-6');

	$effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
	$effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

	let projects = $state<Project[]>([]);
	let recentEvents = $state<DetectionEvent[]>([]);
	let eventsLoading = $state(false);
	let showPacks = $state(false);

	// One project in the scope narrows the API call; none or several means all
	// projects (the SIEM dashboard accepts a single project only).
	const projectId = $derived($scopeStore.projectIds.length === 1 ? $scopeStore.projectIds[0] : undefined);
	const severalProjects = $derived($scopeStore.projectIds.length > 1);
	const timeWindow = $derived(toSecurityWindow($scopeStore.range));

	// A range chosen by hand is fixed: nothing new arrives in it.
	const reachesNow = $derived($scopeStore.range.kind === 'preset');

	let coverage = $state<CoverageSummary | null>(null);
	let coverageFailed = $state(false);
	let coverageSequence = 0;

	let loadKey = '';
	let eventsSequence = 0;

	// A burst of detections arrives as one stream event each: reload once
	// after the burst instead of once per event.
	const REALTIME_RELOAD_DELAY_MS = 1000;
	// Events that never pause must not keep the reload waiting for ever.
	const REALTIME_RELOAD_MAX_WAIT_MS = 5000;
	let burstStartedAt = 0;
	let realtimeReloadTimer: ReturnType<typeof setTimeout> | null = null;

	function scheduleRealtimeReload() {
		if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
		else burstStartedAt = Date.now();
		const left = burstStartedAt + REALTIME_RELOAD_MAX_WAIT_MS - Date.now();
		realtimeReloadTimer = setTimeout(
			() => {
				realtimeReloadTimer = null;
				loadAll();
			},
			Math.max(0, Math.min(REALTIME_RELOAD_DELAY_MS, left))
		);
	}

	onDestroy(() => {
		if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
		siemStore.stopRealtimeUpdates();
	});

	async function loadProjects(orgId: string) {
		try {
			const result = await projectsAPI.getProjects(orgId);
			if ($currentOrganization?.id === orgId) projects = result.projects;
		} catch (e) {
			console.error('Failed to load projects:', e);
			projects = [];
		}
	}

	async function loadDashboard() {
		const org = $currentOrganization;
		if (!org) return;
		siemStore.setWindow(timeWindow);
		await siemStore.loadDashboard(org.id, projectId);
	}

	async function loadRecentEvents() {
		const org = $currentOrganization;
		if (!org) return;
		const sequence = ++eventsSequence;
		eventsLoading = true;
		try {
			const result = await getRecentDetections({
				organizationId: org.id,
				projectId,
				category: 'security',
				...windowBounds(timeWindow),
				limit: 10,
			});
			if (sequence === eventsSequence) recentEvents = result.detections;
		} catch (e) {
			console.error('Failed to load recent events:', e);
		} finally {
			if (sequence === eventsSequence) eventsLoading = false;
		}
	}

	async function loadCoverage() {
		const org = $currentOrganization;
		if (!org) return;
		const sequence = ++coverageSequence;
		coverageFailed = false;
		try {
			const result = await getCoverage({ organizationId: org.id, projectId, window: timeWindow });
			if (sequence === coverageSequence) coverage = result.summary;
		} catch (e) {
			console.error('Failed to load the coverage:', e);
			if (sequence === coverageSequence) coverageFailed = true;
		}
	}

	function loadAll() {
		return Promise.all([loadDashboard(), loadRecentEvents(), loadCoverage()]);
	}

	// The stream keeps the page live; the control adds a manual reload and an optional interval (off).
	const autoRefresh = createAutoRefresh({
		key: 'security-overview',
		onRefresh: loadAll,
		disabled: () => !$currentOrganization,
	});

	async function retry() {
		await loadAll();
	}

	function handleThreatClick(threat: TopThreat) {
		goto(incidentsLink({ ruleId: threat.ruleId }));
	}

	function handleServiceClick(service: AffectedService) {
		goto(incidentsLink({ service: service.serviceName }));
	}

	function handleEventClick(event: DetectionEvent) {
		const href = detectionLink(event);
		if (href) goto(href);
	}

	// Projects follow the organization.
	$effect(() => {
		const org = $currentOrganization;
		if (!browser || !org) {
			projects = [];
			return;
		}
		untrack(() => loadProjects(org.id));
	});

	// Data follows organization, project scope and time range.
	$effect(() => {
		const org = $currentOrganization;
		if (!browser || !org) {
			siemStore.clear();
			recentEvents = [];
			coverage = null;
			loadKey = '';
			return;
		}

		const key = `${org.id}|${projectId ?? ''}|${JSON.stringify(timeWindow)}`;
		if (key === loadKey) return;
		const orgChanged = !loadKey.startsWith(`${org.id}|`);
		loadKey = key;

		untrack(() => {
			if (orgChanged) coverage = null;
			loadAll();
			if (orgChanged) siemStore.startRealtimeUpdates(org.id);
		});
	});

	$effect(() => {
		const event = $lastSseEvent;
		if (!event || !$currentOrganization) return;

		if (
			event.type === 'detection_created' ||
			event.type === 'incident_created' ||
			event.type === 'incident_updated'
		) {
			untrack(scheduleRealtimeReload);
		}
	});

	const quiet = $derived(
		$dashboardStats !== null && !$dashboardStats.totalDetections && !$dashboardStats.totalIncidents
	);
	// Nothing found and nothing looking: the way out is to switch rules on.
	const noRules = $derived(quiet && !$dashboardStats?.enabledRules);
</script>

<svelte:head>
	<title>Security overview - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
	<PageHeader
		title="Security overview"
		description="Detections and incidents found by your detection rules."
	>
		{#snippet meta()}
			<span role="status" class="text-xs">
				{#if !reachesNow}
					<span class="text-muted-foreground">Not live: a past range</span>
				{:else if $sseStatus === 'live'}
					<span class="flex items-center gap-1 {stateTone('ok').text}">
						<Radio class="w-3 h-3 animate-pulse" aria-hidden="true" />
						Live
					</span>
				{:else if $sseStatus === 'reconnecting'}
					<span class="text-warning-text">Reconnecting</span>
				{:else if $sseStatus === 'disconnected'}
					<span class="text-muted-foreground">Not live</span>
				{/if}
			</span>
		{/snippet}
		{#snippet actions()}
			<ScopeBar mode="multi" {projects} hideZoneOnMobile />
			<RefreshControl
				refresh={autoRefresh}
				busy={$dashboardLoading}
				note={reachesNow && $sseStatus === 'live' ? 'Also reloads when an incident changes' : 'Not updating by itself'}
			/>
			<Button variant="outline" size="sm" class="h-8 max-md:h-11 max-md:flex-1" href={incidentsLink({})}>View incidents</Button>
		{/snippet}
	</PageHeader>

	{#if severalProjects}
		<p class="mb-4 text-sm text-muted-foreground">Showing all projects</p>
	{/if}

	{#if $dashboardError}
		<EmptyState variant="error" title="Could not load the overview" description={$dashboardError}>
			{#snippet actions()}
				<Button onclick={retry}>Retry</Button>
			{/snippet}
		</EmptyState>
	{:else if !$dashboardStats}
		<div class="flex gap-3 mb-4">
			{#each Array(4) as _}
				<Skeleton class="h-20 flex-1 rounded-lg" />
			{/each}
		</div>
		<Skeleton class="h-48 w-full rounded-lg mb-4" />
		<Skeleton class="h-64 w-full rounded-lg mb-4" />
		<div class="grid gap-4 md:grid-cols-2 mb-4">
			<Skeleton class="h-48 rounded-lg" />
			<Skeleton class="h-48 rounded-lg" />
		</div>
	{:else if noRules}
		<EmptyState
			variant="setup"
			title="No detection rules are on"
			description="Turn on detection rules to start finding threats in your logs"
		>
			{#snippet actions()}
				<Button onclick={() => goto('/dashboard/security/rules')}>Open detection rules</Button>
				<Button variant="outline" onclick={() => (showPacks = true)}>Browse detection packs</Button>
			{/snippet}
		</EmptyState>
	{:else if quiet}
		<div class="mb-4">
			<EmptyState
				variant="no-data"
				title="No detections in this period"
				description="{$dashboardStats.enabledRules.toLocaleString('en-US')} detection rules are on and found nothing. Try a longer period, or check that they can match your logs."
			>
				{#snippet actions()}
					<Button variant="outline" href="/dashboard/security/coverage">Open ATT&CK coverage</Button>
					<Button variant="outline" href="/dashboard/security/log-sources">Open log sources</Button>
				{/snippet}
			</EmptyState>
		</div>
		<CoverageCard summary={coverage} failed={coverageFailed} />
	{:else}
		<div class="mb-4">
			<StatsBar stats={$dashboardStats} />
		</div>

		<div class="mb-4 grid gap-4 lg:grid-cols-3">
			<div class="min-w-0 lg:col-span-2">
				<TimelineWidget data={$dashboardStats?.timeline} spanMs={windowSpanMs(timeWindow)} />
			</div>
			<SeverityChart distribution={$dashboardStats?.severityDistribution} />
		</div>

		<div class="mb-4">
			<CoverageCard summary={coverage} failed={coverageFailed} />
		</div>

		<div class="mb-4">
			<RecentEventsTable
				events={recentEvents}
				loading={eventsLoading}
				onEventClick={handleEventClick}
			/>
		</div>

		<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
			<TopThreatsCompact
				threats={$dashboardStats?.topThreats}
				onThreatClick={handleThreatClick}
			/>
			<AffectedServicesCompact
				services={$dashboardStats?.affectedServices}
				onServiceClick={handleServiceClick}
			/>
		</div>
	{/if}

	{#if $currentOrganization}
		<DetectionPacksGalleryDialog
			bind:open={showPacks}
			organizationId={$currentOrganization.id}
			categories={['security']}
			canManage={$currentOrganization.role === 'owner' || $currentOrganization.role === 'admin'}
			onSuccess={retry}
		/>
	{/if}
</div>
