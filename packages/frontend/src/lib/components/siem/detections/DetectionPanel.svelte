<!-- A row of the detections list, read without leaving the list: what happened, to whom, why, and what to do. -->
<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import type { DetectionEvent, DetectionGroup } from '@logtide/shared';
	import * as Sheet from '$lib/components/ui/sheet';
	import { Button } from '$lib/components/ui/button';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import MoreActions from '$lib/components/app/MoreActions.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import { shortcutKey } from '$lib/utils/page-shortcuts';
	import X from '@lucide/svelte/icons/x';
	import Maximize2 from '@lucide/svelte/icons/maximize-2';
	import DetectionDialogs from './DetectionDialogs.svelte';
	import DetectionFacts from './DetectionFacts.svelte';
	import DetectionLogs from './DetectionLogs.svelte';
	import DetectionRule from './DetectionRule.svelte';
	import SimilarDetections from './SimilarDetections.svelte';
	import { detectionActions } from './detection-actions';
	import { createDetectionView } from './detection-view.svelte';
	import { detectionHref, groupKey, whatHappened } from './detections-model';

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
		/** The page of the detection opens: what it needs to know of the list is kept now. */
		onOpenPage?: () => void;
		/** Something to do with one log. */
		logActions?: Snippet<[DetectionEvent]>;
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
		onOpenPage,
		logActions,
	}: Props = $props();

	let panel = $state<HTMLElement | null>(null);
	let excepting = $state(false);
	let marking = $state(false);

	// Kept while the panel slides out, so it does not go blank first.
	let shown = $state.raw<DetectionGroup | null>(null);
	$effect.pre(() => {
		if (group) shown = group;
		else if (open) shown = null;
	});

	const view = createDetectionView(() => ({ group: open ? group : null, organizationId, test }));

	const rowKey = $derived(open && group ? groupKey(group) : null);
	$effect(() => {
		if (!rowKey) return;
		untrack(() => {
			excepting = false;
			marking = false;
			panel?.scrollTo?.({ top: 0 });
		});
	});

	const said = $derived(shown ? whatHappened(shown) : null);
	const actions = $derived.by(() => {
		const g = shown;
		if (!g) return null;
		return detectionActions({
			group: g,
			test,
			canManage,
			newest: view.newest,
			onCreate: () => onAction('create', g),
			onAdd: () => onAction('add', g),
			onFalsePositive: () => (marking = true),
			onException: () => (excepting = true),
		});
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
			<div class="flex flex-wrap items-center gap-2">
				{#if shown}<SeverityBadge kind="severity" value={shown.severity} />{/if}
				{#if test}<span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">Test</span>{/if}
				{#if index !== null}
					<span class="text-xs tabular-nums text-muted-foreground">{index + 1} of {size}<span class="max-sm:hidden">{' '}on this page</span></span>
				{/if}
				<div class="ml-auto flex items-center gap-1">
					{#if shown}
						<Button variant="ghost" size="sm" class="px-2 max-md:h-11" href={detectionHref(shown.latestDetectionId)} aria-label="Open full page" onclick={() => onOpenPage?.()}>
							<Maximize2 aria-hidden="true" /><span class="max-sm:hidden">Open full page</span>
						</Button>
					{/if}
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
				<DetectionFacts group={shown} {view} {projectName} {test} />

				<section aria-label="Logs">
					{@render heading(shown.count === 1 ? 'The log that made it fire' : 'The logs that made it fire')}
					<DetectionLogs {view} {logActions} />
				</section>

				<section aria-label="Rule">
					{@render heading(shown.sourceKind === 'detector' ? 'The detector' : 'The rule')}
					<DetectionRule group={shown} newest={view.newest} />
				</section>

				<section aria-label="Similar">
					{@render heading('Similar detections')}
					<SimilarDetections group={shown} {organizationId} {test} {period} />
				</section>
			</div>

			{#if actions}
				<footer class="sticky bottom-0 z-10 border-t bg-background px-4 py-3" aria-label="What to do next">
					<p class="mb-2 text-xs font-medium text-muted-foreground">What to do next</p>
					<div class="flex flex-wrap items-center gap-2">
						{#each [...(actions.main ? [actions.main] : []), ...actions.next] as action (action.label)}
							<Button
								size="sm"
								variant={action === actions.main ? 'default' : 'outline'}
								class="max-md:h-11 max-md:flex-1"
								href={action.href}
								disabled={action.disabled}
								onclick={action.onSelect}
							>
								{action.label}
							</Button>
						{/each}
						<MoreActions actions={actions.rest} label="More for this detection" />
					</div>
				</footer>
			{/if}
		{/if}
	</Sheet.Content>
</Sheet.Root>

{#if shown}
	<DetectionDialogs {organizationId} group={shown} newest={view.newest} {canManage} {test} bind:marking bind:excepting {onMarked} />
{/if}
