<script lang="ts">
	import { untrack } from 'svelte';
	import type { DetectionEvent, DetectionGroup } from '@logtide/shared';
	import * as Sheet from '$lib/components/ui/sheet';
	import { Button } from '$lib/components/ui/button';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import { detectionsAPI } from '$lib/api/detections';
	import DetectionItem from './DetectionItem.svelte';
	import { count, rowEnd, sourceHref } from './detections-model';

	interface Props {
		/** The open row, null when closed. */
		group: DetectionGroup | null;
		organizationId: string;
		/** The row is of rules in test: nothing of it can go into an incident. */
		test?: boolean;
		onClose: () => void;
		onAction: (action: 'create' | 'add', group: DetectionGroup) => void;
	}

	let { group, organizationId, test = false, onClose, onAction }: Props = $props();

	const SIZE = 20;
	let detections = $state<DetectionEvent[]>([]);
	let total = $state(0);
	let page = $state(1);
	let loading = $state(false);
	let error = $state('');
	let seq = 0;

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

	$effect(() => {
		const g = group;
		if (g) untrack(() => void load(g, 1));
	});
</script>

<Sheet.Root open={group !== null} onOpenChange={(v) => !v && onClose()}>
	<Sheet.Content class="w-full gap-4 p-4 sm:max-w-2xl">
		{#if group}
			<div class="space-y-2 pr-8">
				<Sheet.Title class="break-words text-lg font-semibold">{group.ruleTitle}</Sheet.Title>
				<Sheet.Description class="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
					<SeverityBadge kind="severity" value={group.severity} />
					<span class="break-all font-mono">{group.service}</span>
					<span>{count(group.count, 'detection')}</span>
					{#if test}<span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">Test</span>{/if}
				</Sheet.Description>
			</div>
			<div class="flex flex-wrap gap-2">
				{#if !test}
				{#if group.incidentId}
					<Button size="sm" href="/dashboard/incidents/{group.incidentId}">Open incident</Button>
				{/if}
				<Button size="sm" variant={group.incidentId ? 'outline' : 'default'} onclick={() => onAction('create', group)}>
					Create incident
				</Button>
				<Button size="sm" variant="outline" onclick={() => onAction('add', group)}>Add to incident</Button>
				{/if}
				{#if sourceHref(group.sourceKind, group.ruleId)}
					<Button size="sm" variant="ghost" href={sourceHref(group.sourceKind, group.ruleId)}>{group.sourceKind === 'detector' ? 'Open detector' : 'Open rule'}</Button>
				{/if}
			</div>
			{#if loading}
				<p class="text-sm text-muted-foreground" role="status">Loading detections</p>
			{:else if error}
				<div class="space-y-2">
					<p role="alert" class="text-sm text-destructive-text">{error}</p>
					<Button size="sm" variant="outline" onclick={() => group && load(group, page)}>Retry</Button>
				</div>
			{:else if detections.length === 0}
				<p class="text-sm text-muted-foreground">These detections are no longer here. Reload the list.</p>
			{:else}
				<ul class="space-y-2">
					{#each detections as detection (detection.id)}
						<DetectionItem {detection} />
					{/each}
				</ul>
				<Pagination {page} pageSize={SIZE} {total} onPageChange={(p) => group && load(group, p)} />
			{/if}
			<Button variant="outline" class="mt-auto" onclick={onClose}>Close</Button>
		{/if}
	</Sheet.Content>
</Sheet.Root>
