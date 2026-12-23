<!-- Who, where and when of a detection, and the incident it is in. -->
<script lang="ts">
	import type { DetectionGroup } from '@logtide/shared';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import EntityChip from './EntityChip.svelte';
	import { currentOrganization } from '$lib/stores/organization';
	import type { DetectionView } from './detection-view.svelte';
	import { detectionsHref, entitiesOf } from './detections-model';

	interface Props {
		group: DetectionGroup;
		view: DetectionView;
		projectName: string;
		test: boolean;
		/** A narrow column: the names take less of it. */
		narrow?: boolean;
	}

	let { group: g, view, projectName, test, narrow = false }: Props = $props();

	const toSecond = (time: string) => Math.floor(new Date(time).getTime() / 1000);
	const who = $derived(entitiesOf(g, view.detections));
</script>

<dl class="grid gap-x-3 gap-y-2 text-sm {narrow ? 'grid-cols-[4rem_minmax(0,1fr)]' : 'grid-cols-[6rem_minmax(0,1fr)]'}">
	{#if who.length > 0}
		<dt class="text-muted-foreground">Who</dt>
		<dd class="flex min-w-0 flex-wrap gap-1.5">
			{#each who as entity (`${entity.type}:${entity.value}`)}<EntityChip {entity} {test} />{/each}
		</dd>
	{/if}
	<dt class="text-muted-foreground">Where</dt>
	<dd class="min-w-0 break-words">
		<a class="font-mono text-xs text-primary-text hover:underline" href={detectionsHref({ service: g.service, test })}>{g.service}</a>
		<span class="text-muted-foreground">in {projectName}</span>
	</dd>
	<dt class="text-muted-foreground">When</dt>
	<dd>
		<Timestamp value={g.to} showZone />{#if g.count > 1 && toSecond(g.from) !== toSecond(g.to)}<span class="text-muted-foreground">, first <Timestamp value={g.from} showZone /></span>{/if}
	</dd>
	{#if !test}
		<dt class="text-muted-foreground">Incident</dt>
		<dd class="min-w-0 break-words">
			{#if g.incidentId}
				<a class="text-primary-text hover:underline" href="/dashboard/incidents/{g.incidentId}">{view.incidentTitle(g.incidentId) ?? 'See the incident it is in'}</a>
			{:else}
				<span class="text-muted-foreground">{$currentOrganization?.role === 'member' ? 'Not in an incident you can see' : 'Not in an incident'}</span>
			{/if}
		</dd>
	{/if}
</dl>
