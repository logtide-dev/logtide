<!-- One of the logs that made a rule fire, with what the rule matched on marked in it. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { DetectionEvent } from '@logtide/shared';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import KeyValueTable from '$lib/components/app/KeyValueTable.svelte';
	import { Button } from '$lib/components/ui/button';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { logLink } from '$lib/components/siem/shared/log-link';
	import { buildTraceUrl } from '$lib/components/siem/incidents/incident-model';
	import { markMatches, travelAnswerHref } from './detections-model';
	import GoLink from '$lib/components/app/GoLink.svelte';

	interface Props {
		detection: DetectionEvent;
		/** The matched fields are shown from the start. */
		startOpen?: boolean;
		/** Something to do with this log. */
		actions?: Snippet<[DetectionEvent]>;
	}

	let { detection: d, startOpen = false, actions }: Props = $props();

	// svelte-ignore state_referenced_locally
	let open = $state(startOpen);
	const uid = $props.id();
	const at = $derived(d.logTime ?? d.time);
	const fields = $derived(d.matchedFields && Object.keys(d.matchedFields).length > 0 ? d.matchedFields : null);
	const answer = $derived(travelAnswerHref(d));
</script>

<li class="space-y-2 p-3">
	<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-6 text-muted-foreground">
		<Timestamp value={at} showZone />
		<span>{d.logLevel}</span>
		<GoLink class="ml-auto text-xs" href={logLink({ logId: d.logId, projectId: d.projectId, time: at })}>Open log</GoLink>
	</div>
	<p class="max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded-md bg-muted/50 p-2 font-mono text-xs leading-5">
		{#each markMatches(d.logMessage, d.matchedFields) as part, i (i)}{#if part.match}<mark class="rounded-sm bg-warning/30 text-inherit">{part.text}</mark>{:else}{part.text}{/if}{/each}
	</p>
	{#if answer}
		<Button size="sm" variant="outline" class="h-7 px-2 text-xs max-md:h-11" href={answer}>VPN, office or known place? Answer</Button>
	{/if}
	<Button
		variant="ghost"
		size="sm"
		class="-ml-2 h-7 px-2 text-xs max-md:h-11"
		aria-expanded={open}
		aria-controls="{uid}-fields"
		onclick={() => (open = !open)}
	>
		<ChevronDown class="transition-transform {open ? 'rotate-180' : ''}" aria-hidden="true" />
		{open ? 'Hide' : 'Show'} what the rule matched on
	</Button>
	<div id="{uid}-fields" hidden={!open} class="space-y-2">
		{#if open}
			{#if fields}
				<div class="overflow-x-auto"><KeyValueTable data={fields} compact /></div>
			{:else}
				<p class="text-xs text-muted-foreground">No fields were stored with this detection.</p>
			{/if}
			<p class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
				<span>Detected <Timestamp value={d.time} showZone /></span>
				{#if d.traceId}
					<a class="break-all font-mono text-primary-text hover:underline" href={buildTraceUrl(d.traceId, d.projectId)}>Trace {d.traceId}</a>
				{/if}
			</p>
		{/if}
	</div>
	{@render actions?.(d)}
</li>
