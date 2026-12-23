<!-- The rule behind a detection: its name, what it looks for, and who wrote it. -->
<script lang="ts">
	import { getTacticName, type DetectionEvent, type DetectionGroup } from '@logtide/shared';
	import MitreTechniqueBadge from '$lib/components/siem/shared/MitreTechniqueBadge.svelte';
	import { SOURCE_LABEL, sourceHref } from './detections-model';

	interface Props {
		group: DetectionGroup;
		newest: DetectionEvent | null;
	}

	let { group: g, newest }: Props = $props();

	const href = $derived(sourceHref(g.sourceKind, g.ruleId));
</script>

<div class="space-y-1.5 text-sm">
	<p class="break-words">
		{#if href}
			<a class="font-medium text-primary-text hover:underline" {href}>{g.ruleTitle}</a>
		{:else}
			<span class="font-medium">{g.ruleTitle}</span>
		{/if}
		{#if g.sourceKind !== 'sigma'}<span class="text-xs text-muted-foreground">{SOURCE_LABEL[g.sourceKind]}</span>{/if}
	</p>
	{#if newest?.ruleDescription}<p class="break-words text-muted-foreground">{newest.ruleDescription}</p>{/if}
	{#if newest?.mitreTactics?.length || newest?.mitreTechniques?.length}
		<p class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
			{#if newest.mitreTactics?.length}<span>{newest.mitreTactics.map(getTacticName).join(', ')}</span>{/if}
			{#each newest.mitreTechniques ?? [] as technique (technique)}<MitreTechniqueBadge {technique} compact />{/each}
		</p>
	{/if}
	{#if newest?.ruleAuthor}<p class="break-words text-xs text-muted-foreground">Rule by {newest.ruleAuthor}</p>{/if}
</div>
