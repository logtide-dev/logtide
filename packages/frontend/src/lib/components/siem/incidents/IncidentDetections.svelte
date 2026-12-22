<script lang="ts">
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import type { DetectionEvent, IncidentDetectionSummary, IncidentListItem } from '@logtide/shared';
	import { Button } from '$lib/components/ui/button';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import { detectionsAPI } from '$lib/api/detections';
	import DetectionItem from '$lib/components/siem/detections/DetectionItem.svelte';
	import SelectionActions from '$lib/components/siem/detections/SelectionActions.svelte';
	import {
		SOURCE_LABEL,
		count,
		detectionsHref,
		ENTITY_LABEL,
		entityText,
		rowEnd,
	} from '$lib/components/siem/detections/detections-model';

	interface Props {
		incident: IncidentListItem;
		organizationId: string;
		/** Counted by the server over every detection of the incident. */
		summary?: IncidentDetectionSummary;
		/** Detections were moved out: the page reads the incident again. */
		onChanged: () => Promise<void> | void;
	}

	let { incident, organizationId, summary, onChanged }: Props = $props();

	const SIZE = 50;
	const MAX_MOVED = 500;

	let detections = $state<DetectionEvent[]>([]);
	let total = $state(0);
	let page = $state(1);
	let ruleId = $state<string | undefined>(undefined);
	let loading = $state(true);
	let error = $state('');
	let action = $state<'create' | 'add' | null>(null);
	let movedTo = $state<IncidentListItem | null>(null);
	const selected = new SvelteSet<string>();
	/** What is on screen stays until the analyst asks for what arrived since. */
	let shown = $state.raw(untrack(() => summary));
	let shownCount = $state(untrack(() => incident.detectionCount));
	let until: string | undefined;
	let seq = 0;

	const changed = $derived(incident.detectionCount !== shownCount);

	async function load() {
		const mine = ++seq;
		loading = true;
		error = '';
		try {
			const result = await detectionsAPI.ofIncident(incident.id, {
				organizationId,
				ruleId,
				to: until,
				limit: SIZE,
				offset: (page - 1) * SIZE,
			});
			if (mine !== seq) return;
			// Pages are read up to the newest detection of the first read.
			if (!until && !ruleId && page === 1 && result.detections.length > 0) {
				until = rowEnd({ to: new Date(result.detections[0].time).toISOString() });
			}
			detections = result.detections;
			total = result.total;
		} catch (e) {
			if (mine === seq) error = e instanceof Error ? e.message : 'Could not load the detections';
		} finally {
			if (mine === seq) loading = false;
		}
	}

	untrack(() => void load());

	// The summary can come after the first render (or grow while nothing was shown).
	$effect(() => {
		if (!shown && summary) shown = summary;
	});

	function showLatest() {
		until = undefined;
		page = 1;
		shown = summary;
		shownCount = incident.detectionCount;
		void load();
	}

	function filterBy(id: string | undefined) {
		ruleId = id;
		page = 1;
		void load();
	}

	function goTo(next: number) {
		page = next;
		void load();
	}

	function select(id: string, on: boolean) {
		if (on) selected.add(id);
		else selected.delete(id);
	}

	const pageSelected = $derived(detections.filter((d) => selected.has(d.id)).length);

	function selectPage(on: boolean) {
		for (const d of detections) select(d.id, on);
	}

	async function moved(target: IncidentListItem) {
		movedTo = target;
		selected.clear();
		await onChanged();
		showLatest();
	}
</script>

<section aria-label="Detections of the incident" class="space-y-4">
	{#if shown}
		<div class="space-y-3 rounded-lg border bg-card p-3">
			<div>
				<h2 class="mb-2 text-xs font-medium text-muted-foreground">Rules</h2>
				<ul class="space-y-1">
					{#each shown.rules as rule (rule.ruleId)}
						<li class="flex flex-wrap items-center gap-2 text-sm">
							<SeverityBadge kind="severity" value={rule.severity} />
							<button
								type="button"
								class="min-w-0 break-words rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring {ruleId ===
								rule.ruleId
									? 'font-semibold'
									: ''}"
								aria-pressed={ruleId === rule.ruleId}
								title="Show only the detections of this rule"
								onclick={() => filterBy(ruleId === rule.ruleId ? undefined : rule.ruleId)}
							>
								{rule.title}
							</button>
							<span class="ml-auto tabular-nums text-muted-foreground">{rule.count.toLocaleString('en-US')}</span>
							{#if rule.deleted}
								<span class="text-xs text-muted-foreground">{rule.sourceKind === 'detector' ? 'Detector deleted' : 'Rule deleted'}</span>
							{:else if rule.sourceKind === 'detector'}
								<a class="text-xs text-primary-text hover:underline" href="/dashboard/security/detectors/{rule.ruleId}">
									Open detector<span class="sr-only"> {rule.title}</span>
								</a>
							{:else if rule.sourceKind && rule.sourceKind !== 'sigma'}
								<span class="text-xs text-muted-foreground">{SOURCE_LABEL[rule.sourceKind]}</span>
							{:else}
								<a class="text-xs text-primary-text hover:underline" href="/dashboard/security/rules/{rule.ruleId}">
									Open rule<span class="sr-only"> {rule.title}</span>
								</a>
							{/if}
							{#if rule.author}
								<span class="w-full break-words text-xs text-muted-foreground">Rule by {rule.author}</span>
							{/if}
						</li>
					{/each}
				</ul>
			</div>
			{#if shown.entities.length > 0}
				<div>
					<h2 class="mb-2 text-xs font-medium text-muted-foreground">Entities</h2>
					<ul class="flex flex-wrap gap-2">
						{#each shown.entities as e (`${e.type}:${e.value}`)}
							<li class="max-w-full">
								<a
									class="block max-w-[18rem] truncate rounded-full border px-2.5 py-0.5 text-xs hover:bg-muted"
									href={detectionsHref({ entity: { type: e.type, value: e.value } })}
									title={e.value}
								>
									<span class="text-muted-foreground">{ENTITY_LABEL[e.type]}</span>
									<span class="font-mono">{entityText(e.value)}</span>
									<span class="tabular-nums text-muted-foreground">{e.count.toLocaleString('en-US')}</span>
								</a>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
		</div>
	{/if}

	<div class="flex min-h-9 flex-wrap items-center gap-2 text-sm">
		{#if detections.length > 0}
			<label class="flex items-center gap-2 px-3 max-md:h-11">
				<Checkbox
					checked={pageSelected === detections.length}
					indeterminate={pageSelected > 0 && pageSelected < detections.length}
					onCheckedChange={(v) => selectPage(v === true)}
				/>
				This page
			</label>
		{/if}
		<span role="status" class="flex flex-wrap items-center gap-2">
			{#if selected.size > 0}<span class="font-medium">{count(selected.size, 'detection')} selected</span>{/if}
			{#if selected.size > MAX_MOVED}<span class="text-destructive-text">Move at most {MAX_MOVED} at a time</span>{/if}
			{#if changed}<span class="text-muted-foreground">The detections of this incident changed</span>{/if}
		</span>
		{#if selected.size > 0}
			<Button size="sm" variant="outline" disabled={selected.size > MAX_MOVED} onclick={() => (action = 'create')}>
				Move to new incident
			</Button>
			<Button size="sm" variant="outline" disabled={selected.size > MAX_MOVED} onclick={() => (action = 'add')}>
				Move to another incident
			</Button>
			<Button size="sm" variant="ghost" onclick={() => selected.clear()}>Clear selection</Button>
		{/if}
		{#if changed}
			<Button size="sm" variant="outline" onclick={showLatest}>Show latest</Button>
		{/if}
	</div>

	{#if movedTo}
		<p class="text-sm" role="status">
			Detections moved to
			<a class="break-words text-primary-text hover:underline" href="/dashboard/incidents/{movedTo.id}">{movedTo.title}</a>
		</p>
	{/if}

	{#if loading && detections.length === 0}
		<p class="py-6 text-center text-sm text-muted-foreground" role="status">Loading detections</p>
	{:else if error}
		<div class="space-y-2 py-4 text-center">
			<p role="alert" class="text-sm text-destructive-text">{error}</p>
			<Button size="sm" variant="outline" onclick={load}>Retry</Button>
		</div>
	{:else if detections.length === 0}
		<p class="rounded-lg border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
			This incident has no detections
		</p>
	{:else}
		<ul class="space-y-2" aria-busy={loading}>
			{#each detections as detection (detection.id)}
				<DetectionItem {detection} selected={selected.has(detection.id)} onSelect={(on) => select(detection.id, on)} />
			{/each}
		</ul>
		<Pagination {page} pageSize={SIZE} {total} onPageChange={goTo} />
	{/if}
</section>

<SelectionActions
	bind:action
	{organizationId}
	selection={{ detectionEventIds: [...selected] }}
	fromIncidentId={incident.id}
	onDone={moved}
/>
