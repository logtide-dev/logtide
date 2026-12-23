<!-- The logs of a detection, a page at a time. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { DetectionEvent } from '@logtide/shared';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import { Button } from '$lib/components/ui/button';
	import DetectionLog from './DetectionLog.svelte';
	import { LOGS_PER_PAGE, type DetectionView } from './detection-view.svelte';

	interface Props {
		view: DetectionView;
		/** Something to do with one log. */
		logActions?: Snippet<[DetectionEvent]>;
	}

	let { view, logActions }: Props = $props();
</script>

{#if view.error}
	<div class="space-y-2">
		<p role="alert" class="text-sm text-destructive-text">{view.error}</p>
		<Button size="sm" variant="outline" onclick={() => view.load(view.page)}>Retry</Button>
	</div>
{:else if view.detections.length === 0 && view.loading}
	<div class="h-32 animate-pulse rounded-md bg-muted" role="status" aria-label="Loading logs"></div>
{:else if view.detections.length === 0}
	<p class="text-sm text-muted-foreground">These detections are no longer here. Reload the page.</p>
{:else}
	<ul class="divide-y rounded-md border" aria-busy={view.loading}>
		{#each view.detections as detection, i (detection.id)}
			<DetectionLog {detection} startOpen={i === 0} actions={logActions} />
		{/each}
	</ul>
	{#if view.total > LOGS_PER_PAGE}
		<div class="mt-2"><Pagination page={view.page} pageSize={LOGS_PER_PAGE} total={view.total} onPageChange={view.load} /></div>
	{/if}
{/if}
