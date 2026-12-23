<!--
	The body of an incident: what happened, then everything in order. The detections come a part at a
	time from the server, and what is on screen changes only when somebody asks for what arrived since.
-->
<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import type {
		DetectionEvent,
		IncidentComment,
		IncidentDetectionSummary,
		IncidentHistoryEntry,
		IncidentListItem,
		OrganizationMemberWithUser,
	} from '@logtide/shared';
	import type { IncidentSourceEvent } from '$lib/api/incidents';
	import { detectionsAPI } from '$lib/api/detections';
	import { Button } from '$lib/components/ui/button';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import * as Tabs from '$lib/components/ui/tabs';
	import X from '@lucide/svelte/icons/x';
	import SelectionActions from '$lib/components/siem/detections/SelectionActions.svelte';
	import { count, rowEnd } from '$lib/components/siem/detections/detections-model';
	import Notice from '$lib/components/app/Notice.svelte';
	import IncidentStory from './IncidentStory.svelte';
	import IncidentTimeline from './IncidentTimeline.svelte';
	import { buildMergedTimeline, incidentStory } from './incident-model';

	interface Props {
		incident: IncidentListItem;
		organizationId: string;
		/** It is about detections: they are read apart, and can be moved. */
		holdsDetections: boolean;
		/** Counted by the server over every detection of the incident. */
		summary?: IncidentDetectionSummary;
		/** The ones that came with the incident, for when they are not read apart. */
		detections: DetectionEvent[];
		/** Why this reader does not see the detections, and how many there are. */
		withheld?: { reason: string; count: number } | null;
		comments: IncidentComment[];
		history: IncidentHistoryEntry[];
		sourceEvents: IncidentSourceEvent[];
		members: OrganizationMemberWithUser[];
		onCommentAdded: (comment: IncidentComment) => void;
		/** Detections were moved out: the page reads the incident again. */
		onChanged: () => Promise<void> | void;
		notes?: Snippet;
		/** Beside the timeline: the case, and where it comes from. */
		side: Snippet;
		sources: Snippet;
	}

	let {
		incident,
		organizationId,
		holdsDetections,
		summary,
		detections,
		withheld = null,
		comments,
		history,
		sourceEvents,
		members,
		onCommentAdded,
		onChanged,
		notes,
		side,
		sources,
	}: Props = $props();

	const SIZE = 50;
	const MAX_MOVED = 500;
	type View = 'all' | 'detections' | 'comments';

	let view = $state<View>('all');
	let loaded = $state.raw<DetectionEvent[]>([]);
	let total = $state(0);
	let ruleId = $state<string | undefined>(undefined);
	let loading = $state(untrack(() => holdsDetections));
	let error = $state('');
	let action = $state<'create' | 'add' | null>(null);
	let movedTo = $state<IncidentListItem | null>(null);
	const selected = new SvelteSet<string>();
	/** What is on screen stays until the analyst asks for what arrived since. */
	let shown = $state.raw(untrack(() => summary));
	let shownCount = $state(untrack(() => incident.detectionCount));
	let until: string | undefined;
	let seq = 0;

	const changed = $derived(holdsDetections && incident.detectionCount !== shownCount);

	async function load(more = false) {
		const mine = ++seq;
		loading = true;
		error = '';
		try {
			const result = await detectionsAPI.ofIncident(incident.id, {
				organizationId,
				ruleId,
				to: until,
				limit: SIZE,
				offset: more ? loaded.length : 0,
			});
			if (mine !== seq) return;
			// The older ones are read up to the newest of the first read, so that they do not shift.
			if (!until && !ruleId && !more && result.detections.length > 0) {
				until = rowEnd({ to: new Date(result.detections[0].time).toISOString() });
			}
			const known = new Set(more ? loaded.map((d) => d.id) : []);
			loaded = more ? [...loaded, ...result.detections.filter((d) => !known.has(d.id))] : result.detections;
			total = result.total;
		} catch (e) {
			if (mine === seq) error = e instanceof Error ? e.message : 'Could not load the detections';
		} finally {
			if (mine === seq) loading = false;
		}
	}

	// An incident opened by hand can get its first detections while it is on screen.
	let started = false;
	$effect(() => {
		if (!holdsDetections || started) return;
		started = true;
		untrack(() => showLatest());
	});

	// The summary can come after the first render (or grow while nothing was shown).
	$effect(() => {
		if (!shown && summary) shown = summary;
	});

	function showLatest() {
		until = undefined;
		shown = summary;
		shownCount = incident.detectionCount;
		void load();
	}

	function onlyRule(id: string | undefined) {
		if (id === ruleId) return;
		ruleId = id;
		if (id) view = 'detections';
		loaded = [];
		void load();
	}

	function choose(next: View) {
		view = next;
		if (next === 'all') onlyRule(undefined);
	}

	function select(ids: string[], on: boolean) {
		for (const id of ids) {
			if (on) selected.add(id);
			else selected.delete(id);
		}
	}
	const selectedShown = $derived(loaded.filter((d) => selected.has(d.id)).length);

	async function moved(target: IncidentListItem) {
		movedTo = target;
		selected.clear();
		await onChanged();
		showLatest();
	}

	const entries = $derived.by(() => {
		const all = buildMergedTimeline({ detections: holdsDetections ? loaded : detections, comments, history, sourceEvents });
		if (view === 'all') return all;
		return all.filter((e) => e.kind === (view === 'comments' ? 'comment' : 'detection'));
	});
	const story = $derived(incidentStory(incident, holdsDetections ? shown : undefined, sourceEvents, withheld?.count ?? null));
	const ruleTitle = $derived(ruleId ? shown?.rules.find((r) => r.ruleId === ruleId)?.title : undefined);
	const withDetections = $derived(holdsDetections && view !== 'comments');
	const EMPTY: Record<View, string> = {
		all: 'Nothing has happened on this incident yet',
		detections: 'This incident has no detections',
		comments: 'Nobody has written a comment yet',
	};
</script>

{#if withheld}
	<Notice class="mb-4" text={withheld.reason} />
{/if}
<IncidentStory {story} summary={holdsDetections ? shown : undefined} {ruleId} onRule={onlyRule} {notes} />

<!-- The second row takes what the timeline needs, so the cards beside it stay together. -->
<div class="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_21rem] lg:grid-rows-[auto_1fr]">
	<div class="min-w-0 lg:col-start-2 lg:row-start-1">{@render side()}</div>
	<div class="min-w-0 lg:col-start-1 lg:row-span-2 lg:row-start-1">
		<Tabs.Root value={view} onValueChange={(v) => choose(v as View)}>
			<Tabs.List class="max-md:w-full" aria-label="Show in the timeline">
				<Tabs.Trigger value="all" class="max-md:flex-1">All</Tabs.Trigger>
				{#if holdsDetections}
					<Tabs.Trigger value="detections" class="max-md:flex-1">
						Detections ({(incident.detectionCount ?? 0).toLocaleString('en-US')})
					</Tabs.Trigger>
				{/if}
				<Tabs.Trigger value="comments" class="max-md:flex-1">Comments ({comments.length.toLocaleString('en-US')})</Tabs.Trigger>
			</Tabs.List>
			<Tabs.Content value={view} class="space-y-3">
				{#if withDetections}
					<div class="flex min-h-9 flex-wrap items-center gap-2 text-sm">
						{#if loaded.length > 0}
							<label class="flex items-center gap-2 max-md:h-11">
								<Checkbox
									checked={selectedShown === loaded.length}
									indeterminate={selectedShown > 0 && selectedShown < loaded.length}
									onCheckedChange={(v) => select(loaded.map((d) => d.id), v === true)}
								/>
								<!-- It takes the loaded ones only, and says so while there are more. -->
								{loaded.length < total ? `Select the ${loaded.length.toLocaleString('en-US')} detections shown` : 'Select all detections'}
							</label>
						{/if}
						{#if ruleId}
							<Button size="sm" variant="secondary" class="h-auto min-h-8 max-w-full whitespace-normal text-left max-md:min-h-11" onclick={() => onlyRule(undefined)}>
								<span class="min-w-0 break-words">Only {ruleTitle ?? 'one rule'}</span><X aria-hidden="true" /><span class="sr-only">Remove this filter</span>
							</Button>
						{/if}
						<span role="status" class="flex flex-wrap items-center gap-2">
							{#if selected.size > 0}<span class="font-medium">{count(selected.size, 'detection')} selected</span>{/if}
							{#if selected.size > MAX_MOVED}<span class="text-destructive-text">Move at most {MAX_MOVED} at a time</span>{/if}
							{#if changed}<span class="text-muted-foreground">The detections of this incident changed</span>{/if}
						</span>
						{#if selected.size > 0}
							<Button size="sm" variant="outline" class="max-md:h-11" disabled={selected.size > MAX_MOVED} onclick={() => (action = 'create')}>
								Move to new incident
							</Button>
							<Button size="sm" variant="outline" class="max-md:h-11" disabled={selected.size > MAX_MOVED} onclick={() => (action = 'add')}>
								Move to another incident
							</Button>
							<Button size="sm" variant="ghost" class="max-md:h-11" onclick={() => selected.clear()}>Clear selection</Button>
						{/if}
						{#if changed}
							<Button size="sm" variant="outline" class="max-md:h-11" onclick={showLatest}>Show latest</Button>
						{/if}
					</div>
				{/if}
				{#if movedTo}
					<p class="text-sm" role="status">
						Detections moved to
						<a class="break-words text-primary-text hover:underline" href="/dashboard/incidents/{movedTo.id}">{movedTo.title}</a>
					</p>
				{/if}
				{#if withDetections && error}
					<div class="flex flex-wrap items-center gap-3">
						<p role="alert" class="text-sm text-destructive-text">{error}</p>
						<Button size="sm" variant="outline" onclick={() => load(loaded.length > 0)}>Retry</Button>
					</div>
				{/if}
				<IncidentTimeline
					{entries}
					{members}
					{organizationId}
					incidentId={incident.id}
					{onCommentAdded}
					commentBox={view !== 'detections'}
					loading={withDetections && loading && loaded.length === 0}
					empty={EMPTY[view]}
					older={withDetections ? { count: Math.max(0, total - loaded.length), busy: loading, onMore: () => void load(true) } : undefined}
					{selected}
					onSelect={holdsDetections ? select : undefined}
				/>
			</Tabs.Content>
		</Tabs.Root>
	</div>
	<div class="min-w-0 space-y-6 empty:hidden lg:col-start-2 lg:row-start-2">{@render sources()}</div>
</div>

<SelectionActions
	bind:action
	{organizationId}
	selection={{ detectionEventIds: [...selected] }}
	fromIncidentId={incident.id}
	onDone={moved}
/>
