<script lang="ts">
	import type { DetectionEvent } from '@logtide/shared';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import KeyValueTable from '$lib/components/app/KeyValueTable.svelte';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronUp from '@lucide/svelte/icons/chevron-up';
	import { logLink } from '$lib/components/siem/shared/log-link';
	import { buildTraceUrl } from '$lib/components/siem/incidents/incident-model';
	import { detectionHref, detectionsHref, ENTITY_LABEL, entityText, SOURCE_LABEL, sourceHref, travelAnswerHref } from './detections-model';
	import GoLink from '$lib/components/app/GoLink.svelte';
	import { Button } from '$lib/components/ui/button';

	interface Props {
		detection: DetectionEvent;
		/** Given: the row has a checkbox. */
		onSelect?: (selected: boolean) => void;
		selected?: boolean;
	}

	let { detection: d, onSelect, selected = false }: Props = $props();

	let open = $state(false);
	const uid = $props.id();
	const at = $derived(d.logTime ?? d.time);
</script>

<li class="flex items-start gap-3 rounded-lg border bg-card p-3 {selected ? 'bg-muted/50' : ''}">
	{#if onSelect}
		<Checkbox
			class="mt-0.5"
			aria-label="Select detection of {d.ruleTitle}, {d.service}"
			checked={selected}
			onCheckedChange={(v) => onSelect(v === true)}
		/>
	{/if}
	<div class="min-w-0 flex-1">
		<div class="flex flex-wrap items-center gap-2">
			<SeverityBadge kind="severity" value={d.severity} />
			<span class="min-w-0 break-words text-sm font-medium">{d.ruleTitle}</span>
			{#if d.isTest}
				<span class="rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium">Test</span>
			{/if}
			{#if d.sourceKind === 'detector'}
				<a class="text-xs text-primary-text hover:underline" href={sourceHref('detector', d.ruleId)}>
					{SOURCE_LABEL.detector}
				</a>
			{:else if d.sourceKind && d.sourceKind !== 'sigma'}
				<span class="text-xs text-muted-foreground">{SOURCE_LABEL[d.sourceKind]}</span>
			{/if}
			<span class="ml-auto text-xs text-muted-foreground"><Timestamp value={at} showZone /></span>
		</div>
		{#if !open}
			<p class="mt-1 line-clamp-2 break-all font-mono text-xs text-muted-foreground">{d.logMessage}</p>
		{/if}
		<!-- leading-6: every link and button here is 24px tall, the least a finger or a pointer needs. -->
		<div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-6">
			<a class="max-w-full truncate font-mono text-primary-text hover:underline" href={detectionsHref({ service: d.service, test: !!d.isTest })}>
				{d.service}
			</a>
			{#each (d.entities ?? []).filter((e) => e.type !== 'service') as e (`${e.type}:${e.value}`)}
				<a
					class="max-w-full truncate text-primary-text hover:underline"
					href={detectionsHref({ entity: { type: e.type, value: e.value }, test: !!d.isTest })}
					title={e.value}
				>
					{ENTITY_LABEL[e.type]}: {entityText(e.value)}
				</a>
			{/each}
			<GoLink class="text-xs" href={logLink({ logId: d.logId, projectId: d.projectId, time: at })}>
				Open log
			</GoLink>
			<GoLink class="text-xs" href={detectionHref(d.id)}>Open detection</GoLink>
			{#if travelAnswerHref(d)}
				<Button size="sm" variant="outline" class="h-7 px-2 text-xs max-md:h-11" href={travelAnswerHref(d)}>VPN, office or known place? Answer</Button>
			{/if}
			<Button
				size="sm"
				variant="ghost"
				class="-mx-2 h-6 gap-1 px-2 text-xs max-md:h-11"
				aria-expanded={open}
				aria-controls="{uid}-details"
				onclick={() => (open = !open)}
			>
				{#if open}
					<ChevronUp class="size-3.5" aria-hidden="true" /> Hide details
				{:else}
					<ChevronDown class="size-3.5" aria-hidden="true" /> Show details
				{/if}
			</Button>
		</div>
		{#if open}
			<div id="{uid}-details" class="mt-3 space-y-3">
				<p class="max-h-60 overflow-y-auto whitespace-pre-wrap break-all rounded border bg-background p-2 font-mono text-sm">
					{d.logMessage}
				</p>
				<div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
					<span>Level: {d.logLevel}</span>
					<span>Detected <Timestamp value={d.time} showZone /></span>
					{#if d.traceId}
						<a class="break-all font-mono text-primary-text hover:underline" href={buildTraceUrl(d.traceId, d.projectId)}>
							Trace {d.traceId}
						</a>
					{/if}
					{#if d.mitreTechniques?.length}
						<span class="break-words">MITRE: {d.mitreTechniques.join(', ')}</span>
					{/if}
				</div>
				{#if d.ruleAuthor}
					<p class="break-words text-xs text-muted-foreground">Rule by {d.ruleAuthor}</p>
				{/if}
				{#if d.ruleDescription}
					<p class="break-words text-xs text-muted-foreground">{d.ruleDescription}</p>
				{/if}
				{#if d.matchedFields && Object.keys(d.matchedFields).length > 0}
					<div class="overflow-x-auto"><KeyValueTable data={d.matchedFields} compact /></div>
				{/if}
			</div>
		{/if}
	</div>
</li>
