<!-- Detections one rule made close to each other: one line, and each of them on request. -->
<script lang="ts">
	import type { DetectionEntityRef, DetectionEvent } from '@logtide/shared';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import DetectionItem from '$lib/components/siem/detections/DetectionItem.svelte';
	import { ENTITY_LABEL, entityText } from '$lib/components/siem/detections/detections-model';
	import { spanText } from './incident-model';

	interface Props {
		/** Newest first, two or more. */
		detections: DetectionEvent[];
		selected?: ReadonlySet<string>;
		/** Given: they can be selected. */
		onSelect?: (ids: string[], on: boolean) => void;
	}

	let { detections, selected, onSelect }: Props = $props();

	const NAMED = 3;
	let open = $state(false);
	const uid = $props.id();
	const newest = $derived(detections[0]);
	const moments = $derived(detections.map((d) => new Date(d.logTime ?? d.time).getTime()));
	const last = $derived(new Date(Math.max(...moments)));
	const span = $derived(spanText(new Date(Math.min(...moments)), last));
	const services = $derived([...new Set(detections.map((d) => d.service))]);
	const entities = $derived.by(() => {
		const seen = new Map<string, DetectionEntityRef>();
		for (const e of detections.flatMap((d) => d.entities ?? [])) if (e.type !== 'service') seen.set(`${e.type}:${e.value}`, e);
		return [...seen.values()];
	});
	const chosen = $derived(detections.filter((d) => selected?.has(d.id)).length);
</script>

<div class="flex items-start gap-3 rounded-lg border bg-card p-3">
	{#if onSelect}
		<Checkbox
			class="mt-0.5"
			aria-label="Select {detections.length} detections of {newest.ruleTitle}"
			checked={chosen === detections.length}
			indeterminate={chosen > 0 && chosen < detections.length}
			onCheckedChange={(v) => onSelect(detections.map((d) => d.id), v === true)}
		/>
	{/if}
	<div class="min-w-0 flex-1">
		<div class="flex flex-wrap items-center gap-2 text-sm">
			<SeverityBadge kind="severity" value={newest.severity} />
			<span class="min-w-0 break-words"><span class="font-medium">{newest.ruleTitle}</span>, {detections.length.toLocaleString('en-US')} times {span}</span>
			<span class="ml-auto text-xs text-muted-foreground"><Timestamp value={last} showZone /></span>
		</div>
		{#if !open}<p class="mt-1 truncate font-mono text-xs text-muted-foreground" title={newest.logMessage}>{newest.logMessage}</p>{/if}
		<div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-6 text-muted-foreground">
			<span class="max-w-full truncate font-mono">{services.slice(0, NAMED).join(', ')}{services.length > NAMED ? ` and ${services.length - NAMED} more` : ''}</span>
			{#each entities.slice(0, NAMED) as e (`${e.type}:${e.value}`)}
				<span class="max-w-full truncate">{ENTITY_LABEL[e.type]}: {entityText(e.value)}</span>
			{/each}
			{#if entities.length > NAMED}<span>and {entities.length - NAMED} more</span>{/if}
			<button
				type="button"
				class="inline-flex items-center gap-1 rounded-sm text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
				aria-expanded={open}
				aria-controls="{uid}-each"
				onclick={() => (open = !open)}
			>
				<ChevronDown class="size-3.5 transition-transform {open ? 'rotate-180' : ''}" aria-hidden="true" />
				{open ? 'Fold them' : 'Show each one'}<span class="sr-only"> of {newest.ruleTitle}</span>
			</button>
		</div>
		<ul id="{uid}-each" hidden={!open} class="mt-3 space-y-2">
			{#if open}
				{#each detections as detection (detection.id)}
					<DetectionItem
						{detection}
						selected={selected?.has(detection.id) ?? false}
						onSelect={onSelect && ((on) => onSelect([detection.id], on))}
					/>
				{/each}
			{/if}
		</ul>
	</div>
</div>
