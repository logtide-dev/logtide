<!-- A row of the detections list, read without leaving the list: what happened, to whom, why, and what to do. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import { getTacticName, type DetectionEvent, type DetectionGroup } from '@logtide/shared';
	import * as Sheet from '$lib/components/ui/sheet';
	import { Button } from '$lib/components/ui/button';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import MoreActions from '$lib/components/app/MoreActions.svelte';
	import type { MoreAction } from '$lib/components/app/more-actions';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import AddExceptionDialog from '$lib/components/siem/shared/AddExceptionDialog.svelte';
	import FalsePositiveDialog from '$lib/components/siem/incidents/FalsePositiveDialog.svelte';
	import MitreTechniqueBadge from '$lib/components/siem/shared/MitreTechniqueBadge.svelte';
	import { logLink } from '$lib/components/siem/shared/log-link';
	import { prefillFromMatch } from '$lib/components/siem/rules/exception-prefill';
	import { shortcutKey } from '$lib/utils/page-shortcuts';
	import { detectionsAPI } from '$lib/api/detections';
	import { getIncident } from '$lib/api/siem';
	import X from '@lucide/svelte/icons/x';
	import DetectionLog from './DetectionLog.svelte';
	import SimilarDetections from './SimilarDetections.svelte';
	import { detectionsHref, entitiesOf, ENTITY_LABEL, entityText, rowEnd, SOURCE_LABEL, sourceHref, whatHappened } from './detections-model';

	interface Props {
		open: boolean;
		/** The open row; null while a linked one is looked up. */
		group: DetectionGroup | null;
		/** Why there is no row, once that is known. */
		problem?: 'missing' | 'failed' | null;
		organizationId: string;
		projectName: string;
		/** The row is of rules in test: nothing of it can go into an incident. */
		test?: boolean;
		/** Owners and admins add exceptions. */
		canManage: boolean;
		/** Place among the rows of the page, from 0; null for one that is not listed. */
		index: number | null;
		size: number;
		period: { from: string; to?: string };
		onStep: (delta: 1 | -1) => void;
		onClose: () => void;
		onRetry: () => void;
		onAction: (action: 'create' | 'add', group: DetectionGroup) => void;
		/** Marked as a false positive. */
		onMarked: (exceptions: number) => void;
		/** Puts the focus back on the row; false when it is not there. */
		focusRow: () => boolean;
	}

	let {
		open,
		group,
		problem = null,
		organizationId,
		projectName,
		test = false,
		canManage,
		index,
		size,
		period,
		onStep,
		onClose,
		onRetry,
		onAction,
		onMarked,
		focusRow,
	}: Props = $props();

	const SIZE = 20;
	let panel = $state<HTMLElement | null>(null);
	let detections = $state<DetectionEvent[]>([]);
	let total = $state(0);
	let page = $state(1);
	let loading = $state(false);
	let error = $state('');
	let excepting = $state(false);
	let marking = $state(false);
	let seq = 0;

	// Kept while the panel slides out, so it does not go blank first.
	let shown = $state.raw<DetectionGroup | null>(null);
	$effect.pre(() => {
		if (group) shown = group;
		else if (open) shown = null;
	});

	async function load(g: DetectionGroup, at: number) {
		const mine = ++seq;
		page = at;
		loading = true;
		error = '';
		try {
			const result = await detectionsAPI.list({
				organizationId,
				like: g.latestDetectionId,
				test,
				from: g.from,
				to: rowEnd(g),
				limit: SIZE,
				offset: (at - 1) * SIZE,
			});
			if (mine !== seq) return;
			detections = result.detections;
			total = result.total;
		} catch (e) {
			if (mine === seq) error = e instanceof Error ? e.message : 'Could not load the detections';
		} finally {
			if (mine === seq) loading = false;
		}
	}

	// A list read again gives the same row as a new object: that is no reason to load.
	const loadKey = $derived(open && group ? `${group.latestDetectionId} ${group.from} ${group.to}` : null);
	$effect(() => {
		if (!loadKey) return;
		untrack(() => {
			detections = [];
			total = 0;
			excepting = false;
			marking = false;
			panel?.scrollTo?.({ top: 0 });
			if (group) void load(group, 1);
		});
	});

	const toSecond = (time: string) => Math.floor(new Date(time).getTime() / 1000);

	// Asked once per incident; without an answer the link stays as it is.
	let incidentTitles = $state<Record<string, string>>({});
	$effect(() => {
		const id = open ? group?.incidentId : null;
		if (!id || untrack(() => incidentTitles[id])) return;
		(async () => (await getIncident(id, organizationId)).incident.title)()
			.then((title) => (incidentTitles[id] = title))
			.catch(() => {});
	});

	const newest = $derived(detections[0] ?? null);
	const said = $derived(shown ? whatHappened(shown) : null);
	const who = $derived(shown ? entitiesOf(shown, detections) : []);
	const rule = $derived(shown ? sourceHref(shown.sourceKind, shown.ruleId) : null);
	const canExcept = $derived(!!shown && canManage && shown.sourceKind === 'sigma' && (test || !shown.incidentId));
	const around = $derived(newest ? logLink({ logId: newest.logId, projectId: newest.projectId, time: newest.logTime ?? newest.time }) : null);

	const more = $derived.by<MoreAction[]>(() => {
		const g = shown;
		if (!g || test) return [];
		return [
			...(g.incidentId ? [{ label: 'Create a new incident', onSelect: () => onAction('create', g) }] : []),
			{ label: g.incidentId ? 'Add to another incident' : 'Add to an open incident', onSelect: () => onAction('add', g) },
		];
	});
</script>

{#snippet heading(text: string)}<h3 class="mb-2 text-sm font-semibold">{text}</h3>{/snippet}

<Sheet.Root {open} onOpenChange={(v) => !v && onClose()}>
	<Sheet.Content
		bind:ref={panel}
		tabindex={-1}
		class="w-full gap-0 p-0 outline-none sm:max-w-2xl"
		data-testid="detection-panel"
		onOpenAutoFocus={(e) => {
			e.preventDefault();
			panel?.focus();
		}}
		onCloseAutoFocus={(e) => {
			if (focusRow()) e.preventDefault();
		}}
	>
		<header class="sticky top-0 z-10 space-y-2 border-b bg-background px-4 py-3">
			<div class="flex items-center gap-2">
				{#if shown}<SeverityBadge kind="severity" value={shown.severity} />{/if}
				{#if test}<span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">Test</span>{/if}
				{#if index !== null}
					<span class="text-xs tabular-nums text-muted-foreground">{index + 1} of {size}<span class="max-sm:hidden">{' '}on this page</span></span>
				{/if}
				<div class="ml-auto flex items-center gap-1">
					<Button variant="ghost" size="sm" class="px-2 max-md:h-11" disabled={index === null || index === 0} onclick={() => onStep(-1)} {@attach shortcutKey('k', 'Previous detection')}>
						Previous
					</Button>
					<Button variant="ghost" size="sm" class="px-2 max-md:h-11" disabled={index === null || index >= size - 1} onclick={() => onStep(1)} {@attach shortcutKey('j', 'Next detection')}>
						Next
					</Button>
					<Button variant="ghost" size="icon" class="size-9 max-md:size-11" aria-label="Close" onclick={onClose}><X aria-hidden="true" /></Button>
				</div>
			</div>
			<Sheet.Title class="break-words text-lg font-semibold">{shown?.ruleTitle ?? 'Detection'}</Sheet.Title>
			<Sheet.Description class="break-words text-sm">
				{#if shown && said}
					{said.did} <strong class="font-semibold">{said.times}</strong> on <strong class="font-semibold">{shown.service}</strong>{#if said.who}, {said.before}
						<strong class="font-semibold">{said.who}</strong>{/if}.
				{:else if !problem}
					Loading the detection
				{/if}
			</Sheet.Description>
		</header>

		{#if !shown}
			<div class="p-4">
				{#if problem === 'missing'}
					<EmptyState
						variant="no-results"
						title="This detection is no longer here"
						description="Detections are kept for a limited time, and the ones of rules in test are listed apart."
					/>
				{:else if problem === 'failed'}
					<EmptyState variant="error" title="Could not load the detection">
						{#snippet actions()}<Button variant="outline" size="sm" onclick={onRetry}>Retry</Button>{/snippet}
					</EmptyState>
				{:else}
					<div class="space-y-3" aria-hidden="true">
						{#each [1, 2, 3] as i (i)}<div class="h-20 animate-pulse rounded-md bg-muted"></div>{/each}
					</div>
				{/if}
			</div>
		{:else}
			<div class="flex-1 space-y-6 p-4">
				<dl class="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
					{#if who.length > 0}
						<dt class="text-muted-foreground">Who</dt>
						<dd class="flex flex-wrap gap-1.5">
							{#each who as e (`${e.type}:${e.value}`)}
								<a
									class="inline-flex min-h-6 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-9"
									href={detectionsHref({ entity: e, test })}
									title="Show only detections of {e.value}"
								>
									<span class="text-muted-foreground">{ENTITY_LABEL[e.type]}</span>
									<span class="truncate font-mono">{entityText(e.value)}</span>
								</a>
							{/each}
						</dd>
					{/if}
					<dt class="text-muted-foreground">Where</dt>
					<dd class="min-w-0 break-words">
						<a class="font-mono text-xs text-primary-text hover:underline" href={detectionsHref({ service: shown.service, test })}>{shown.service}</a>
						<span class="text-muted-foreground">in {projectName}</span>
					</dd>
					<dt class="text-muted-foreground">When</dt>
					<dd>
						<Timestamp value={shown.to} showZone />{#if shown.count > 1 && toSecond(shown.from) !== toSecond(shown.to)}<span class="text-muted-foreground">, first <Timestamp value={shown.from} showZone /></span>{/if}
					</dd>
					{#if !test}
						<dt class="text-muted-foreground">Incident</dt>
						<dd>
							{#if shown.incidentId}
								<a class="text-primary-text hover:underline" href="/dashboard/incidents/{shown.incidentId}">{incidentTitles[shown.incidentId] ?? 'See the incident it is in'}</a>
							{:else}
								<span class="text-muted-foreground">Not in an incident</span>
							{/if}
						</dd>
					{/if}
				</dl>

				<section aria-label="Logs">
					{@render heading(shown.count === 1 ? 'The log that made it fire' : 'The logs that made it fire')}
					{#if error}
						<div class="space-y-2">
							<p role="alert" class="text-sm text-destructive-text">{error}</p>
							<Button size="sm" variant="outline" onclick={() => shown && load(shown, page)}>Retry</Button>
						</div>
					{:else if loading && detections.length === 0}
						<div class="h-32 animate-pulse rounded-md bg-muted" role="status" aria-label="Loading logs"></div>
					{:else if detections.length === 0}
						<p class="text-sm text-muted-foreground">These detections are no longer here. Reload the list.</p>
					{:else}
						<ul class="divide-y rounded-md border" aria-busy={loading}>
							{#each detections as detection, i (detection.id)}
								<DetectionLog {detection} startOpen={i === 0} />
							{/each}
						</ul>
						{#if total > SIZE}
							<div class="mt-2"><Pagination {page} pageSize={SIZE} {total} onPageChange={(p) => shown && load(shown, p)} /></div>
						{/if}
					{/if}
				</section>

				<section aria-label="Rule" class="space-y-1.5 text-sm">
					{@render heading(shown.sourceKind === 'detector' ? 'The detector' : 'The rule')}
					<p class="break-words">
						{#if rule}
							<a class="font-medium text-primary-text hover:underline" href={rule}>{shown.ruleTitle}</a>
						{:else}
							<span class="font-medium">{shown.ruleTitle}</span>
						{/if}
						{#if shown.sourceKind !== 'sigma'}<span class="text-xs text-muted-foreground">{SOURCE_LABEL[shown.sourceKind]}</span>{/if}
					</p>
					{#if newest?.ruleDescription}<p class="break-words text-muted-foreground">{newest.ruleDescription}</p>{/if}
					{#if newest?.mitreTactics?.length || newest?.mitreTechniques?.length}
						<p class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
							{#if newest.mitreTactics?.length}<span>{newest.mitreTactics.map(getTacticName).join(', ')}</span>{/if}
							{#each newest.mitreTechniques ?? [] as technique (technique)}<MitreTechniqueBadge {technique} compact />{/each}
						</p>
					{/if}
					{#if newest?.ruleAuthor}<p class="break-words text-xs text-muted-foreground">Rule by {newest.ruleAuthor}</p>{/if}
				</section>

				<section aria-label="Similar">
					{@render heading('Similar detections')}
					<SimilarDetections group={shown} {organizationId} {test} {period} />
				</section>
			</div>

			<footer class="sticky bottom-0 z-10 border-t bg-background px-4 py-3" aria-label="What to do next">
				<p class="mb-2 text-xs font-medium text-muted-foreground">What to do next</p>
				<div class="flex flex-wrap items-center gap-2">
					{#if !test}
						{#if shown.incidentId}
							<Button size="sm" class="max-md:h-11 max-md:flex-1" href="/dashboard/incidents/{shown.incidentId}">Open incident</Button>
							<Button size="sm" variant="outline" class="max-md:h-11 max-md:flex-1" onclick={() => (marking = true)}>Mark as false positive</Button>
						{:else}
							<Button size="sm" class="max-md:h-11 max-md:flex-1" onclick={() => shown && onAction('create', shown)}>Create incident</Button>
						{/if}
					{/if}
					{#if canExcept}
						<Button size="sm" variant="outline" class="max-md:h-11 max-md:flex-1" disabled={!newest} onclick={() => (excepting = true)}>
							False positive: add exception
						</Button>
					{/if}
					{#if around}
						<Button size="sm" variant="outline" class="max-md:h-11 max-md:flex-1" href={around}>Logs around it</Button>
					{/if}
					<MoreActions actions={more} label="More for this detection" />
				</div>
			</footer>
		{/if}
	</Sheet.Content>
</Sheet.Root>

{#if shown?.incidentId}
	<FalsePositiveDialog
		bind:open={marking}
		{organizationId}
		incidentId={shown.incidentId}
		canAddExceptions={canManage}
		onDone={(_, exceptions) => onMarked(exceptions)}
	/>
{/if}
{#if shown && newest && canExcept}
	<AddExceptionDialog
		bind:open={excepting}
		{organizationId}
		ruleId={shown.ruleId}
		ruleTitle={shown.ruleTitle}
		prefill={prefillFromMatch({ service: newest.service, entities: newest.entities ?? (shown.entity ? [shown.entity] : []) })}
	/>
{/if}
