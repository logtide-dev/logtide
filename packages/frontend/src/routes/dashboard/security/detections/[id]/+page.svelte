<!-- One detection with room to read it. The side panel of the list shows the same parts. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import type { DetectionGroup, IncidentListItem } from '@logtide/shared';
	import { currentOrganization } from '$lib/stores/organization';
	import { layoutStore } from '$lib/stores/layout';
	import { toastStore } from '$lib/stores/toast';
	import { projectsAPI } from '$lib/api/projects';
	import { DetectionApiError } from '$lib/api/detections';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import { shortcutKey } from '$lib/utils/page-shortcuts';
	import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import { Button } from '$lib/components/ui/button';
	import DetectionDialogs from '$lib/components/siem/detections/DetectionDialogs.svelte';
	import DetectionFacts from '$lib/components/siem/detections/DetectionFacts.svelte';
	import DetectionLogs from '$lib/components/siem/detections/DetectionLogs.svelte';
	import DetectionRule from '$lib/components/siem/detections/DetectionRule.svelte';
	import LogsAround from '$lib/components/siem/detections/LogsAround.svelte';
	import SelectionActions from '$lib/components/siem/detections/SelectionActions.svelte';
	import SimilarDetections from '$lib/components/siem/detections/SimilarDetections.svelte';
	import { detectionActions } from '$lib/components/siem/detections/detection-actions';
	import { findAnyRow, findRow } from '$lib/components/siem/detections/detection-lookup';
	import { readTrail } from '$lib/components/siem/detections/detection-trail';
	import { createDetectionView } from '$lib/components/siem/detections/detection-view.svelte';
	import { count, detectionHref, groupRef, happenedText } from '$lib/components/siem/detections/detections-model';

	const LIST = '/dashboard/security/detections';
	const SIMILAR_DAYS = 7;

	let maxWidthClass = $state('max-w-7xl');
	let containerPadding = $state('px-4 py-6');
	$effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
	$effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

	const orgId = $derived($currentOrganization?.id ?? null);
	const id = $derived(page.params.id ?? '');
	const canManage = $derived($currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin');
	/** The list it was opened from, if any: what is before and after it. */
	const trail = $derived(orgId ? readTrail(orgId, id) : null);

	let group = $state.raw<DetectionGroup | null>(null);
	let test = $state(false);
	let problem = $state<'missing' | 'failed' | 'denied' | null>(null);
	let busy = $state(false);
	let projects = $state.raw<{ id: string; name: string }[]>([]);
	let marking = $state(false);
	let excepting = $state(false);
	let action = $state<'create' | 'add' | null>(null);
	let similarSince = $state('');
	let seq = 0;

	const view = createDetectionView(() => ({ group, organizationId: orgId ?? '', test }));

	async function find() {
		const org = orgId;
		if (!org || !id) return;
		const mine = ++seq;
		problem = null;
		marking = false;
		excepting = false;
		action = null;
		similarSince = new Date(Date.now() - SIMILAR_DAYS * 86_400_000).toISOString();
		if (trail) {
			// The row as the list had it: nothing to wait for.
			group = trail.rows[trail.index];
			test = trail.test;
			return;
		}
		group = null;
		busy = true;
		try {
			const found = await findAnyRow(org, id);
			if (mine !== seq) return;
			if (!found) problem = 'missing';
			else ({ group, test } = found);
		} catch (e) {
			if (mine === seq) problem = e instanceof DetectionApiError && e.status === 403 ? 'denied' : 'failed';
		} finally {
			if (mine === seq) busy = false;
		}
	}

	$effect(() => {
		void orgId;
		void id;
		untrack(() => void find());
	});

	$effect(() => {
		const org = orgId;
		if (!org) return;
		projectsAPI
			.getProjects(org)
			.then((r) => {
				if (orgId === org) projects = r.projects;
			})
			.catch(() => {});
	});

	/** Reads the row again from where it starts; what is on screen stays when that fails. */
	async function reload() {
		const org = orgId;
		const from = group?.from;
		if (!org || !from) return find();
		const mine = ++seq;
		busy = true;
		try {
			const next = await findRow(org, id, test, from);
			if (mine !== seq) return;
			if (next) group = next;
			else {
				group = null;
				problem = 'missing';
			}
		} catch (e) {
			if (mine === seq) toastStore.error(e instanceof Error ? e.message : 'Could not reload the detection');
		} finally {
			if (mine === seq) busy = false;
		}
	}

	const autoRefresh = createAutoRefresh({
		key: 'detection-detail',
		onRefresh: reload,
		disabled: () => !group || marking || excepting || action !== null,
	});

	function step(delta: 1 | -1) {
		const next = trail?.rows[trail.index + delta];
		if (next) void goto(detectionHref(next.latestDetectionId), { replaceState: true, keepFocus: true });
	}

	function marked(exceptions: number) {
		toastStore.success(
			exceptions === 0 ? 'Incident marked as false positive' : `Incident marked as false positive, ${count(exceptions, 'exception')} added`
		);
		void reload();
	}

	function done(incident: IncidentListItem, what: 'create' | 'add') {
		if (what === 'create') void goto(`/dashboard/incidents/${incident.id}`);
		else void reload();
	}

	const actions = $derived(
		group
			? detectionActions({
					group,
					test,
					canManage,
					newest: view.newest,
					onCreate: () => (action = 'create'),
					onAdd: () => (action = 'add'),
					onFalsePositive: () => (marking = true),
					onException: () => (excepting = true),
				})
			: null
	);
	const title = $derived(group?.ruleTitle ?? (problem === 'missing' ? 'Detection not found' : 'Detection'));
	const projectName = $derived(
		group?.projectId ? (projects.find((p) => p.id === group!.projectId)?.name ?? 'Unknown project') : 'No project'
	);
	const CARD = 'min-w-0 rounded-lg border bg-card p-4';
</script>

<svelte:head>
	<title>{title} - LogTide</title>
</svelte:head>

{#snippet heading(text: string)}<h2 class="mb-3 text-sm font-semibold">{text}</h2>{/snippet}

<div class="container mx-auto {containerPadding} {maxWidthClass}">
	<SecurityHeader
		section="detections"
		{title}
		description={group ? happenedText(group) : problem ? undefined : 'Loading the detection'}
		breadcrumbs={[{ label: 'Detections', href: trail?.back ?? LIST }, { label: title }]}
		more={actions ? [...actions.next, ...actions.rest] : []}
	>
		{#snippet meta()}
			{#if group}<SeverityBadge kind="severity" value={group.severity} />{/if}
			{#if group && test}<span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">Test</span>{/if}
		{/snippet}
		{#snippet scope()}
			{#if trail}
				<div class="flex items-center gap-1" role="group" aria-label="Detections of the list">
					<span class="mr-1 text-xs tabular-nums text-muted-foreground">{trail.index + 1} of {trail.rows.length}</span>
					<Button variant="ghost" size="sm" class="px-2 max-md:h-11" disabled={trail.index === 0} onclick={() => step(-1)} {@attach shortcutKey('k', 'Previous detection')}>
						Previous
					</Button>
					<Button variant="ghost" size="sm" class="px-2 max-md:h-11" disabled={trail.index >= trail.rows.length - 1} onclick={() => step(1)} {@attach shortcutKey('j', 'Next detection')}>
						Next
					</Button>
				</div>
			{/if}
			{#if !problem}<RefreshControl refresh={autoRefresh} busy={busy || view.loading} />{/if}
		{/snippet}
		{#snippet primary()}
			{#if actions?.main}
				<Button size="sm" class="h-9 max-md:h-11 max-md:flex-1" href={actions.main.href} onclick={actions.main.onSelect}>{actions.main.label}</Button>
			{/if}
		{/snippet}
	</SecurityHeader>

	{#if problem === 'missing'}
		<EmptyState
			variant="no-results"
			title="Detection not found"
			description="It may be older than what is kept, or it belongs to another organization."
		>
			{#snippet actions()}<Button variant="outline" href={LIST}>Back to detections</Button>{/snippet}
		</EmptyState>
	{:else if problem === 'denied'}
		<EmptyState variant="error" title="You cannot see this detection" description="Ask an owner or admin of the organization for access." />
	{:else if problem === 'failed'}
		<EmptyState variant="error" title="Could not load the detection">
			{#snippet actions()}<Button variant="outline" onclick={find}>Retry</Button>{/snippet}
		</EmptyState>
	{:else}
		<div class="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]" aria-busy={!group}>
			{#if group}
				<div class="min-w-0 space-y-6">
					<section aria-label="Logs" class={CARD}>
						{@render heading(group.count === 1 ? 'The log that made it fire' : 'The logs that made it fire')}
						<DetectionLogs {view} />
					</section>
					{#if group.projectId}
						<section aria-label="Logs around it" class={CARD}>
							{@render heading(group.count === 1 ? 'The logs around it' : 'The logs around the last one')}
							{#if view.newest?.projectId}
								<LogsAround detection={view.newest} />
							{:else if view.loading}
								<div class="h-72 animate-pulse rounded-md bg-muted" aria-hidden="true"></div>
							{:else}
								<p class="text-sm text-muted-foreground">These logs are no longer stored.</p>
							{/if}
						</section>
					{/if}
				</div>
				<div class="min-w-0 space-y-6">
					<section aria-label="Who, where and when" class={CARD}>
						<DetectionFacts {group} {view} {projectName} {test} narrow />
					</section>
					<section aria-label="Rule" class={CARD}>
						{@render heading(group.sourceKind === 'detector' ? 'The detector' : 'The rule')}
						<DetectionRule {group} newest={view.newest} />
					</section>
					<section aria-label="Similar" class={CARD}>
						{@render heading('Similar in the last 7 days')}
						<SimilarDetections {group} organizationId={orgId ?? ''} {test} period={{ from: similarSince }} during="in the last 7 days" pages />
					</section>
				</div>
			{:else}
				<div class="h-[34rem] animate-pulse rounded-lg border bg-muted/40" role="status" aria-label="Loading the detection"></div>
				<div class="space-y-6" aria-hidden="true">
					{#each ['h-40', 'h-32', 'h-44'] as height (height)}<div class="animate-pulse rounded-lg border bg-muted/40 {height}"></div>{/each}
				</div>
			{/if}
		</div>
	{/if}
</div>

{#if group && orgId}
	<DetectionDialogs organizationId={orgId} {group} newest={view.newest} {canManage} {test} bind:marking bind:excepting onMarked={marked} />
	<SelectionActions bind:action organizationId={orgId} selection={{ detectionGroups: [groupRef(group)] }} onDone={done} />
{/if}
