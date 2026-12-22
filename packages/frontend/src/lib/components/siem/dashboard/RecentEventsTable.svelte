<script lang="ts">
	import { goto } from '$app/navigation';
	import type { DetectionEvent } from '$lib/api/siem';
	import SeverityBadge from '../shared/SeverityBadge.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import { Card, CardContent, CardHeader, CardTitle } from '$lib/components/ui/card';
	import Button from '$lib/components/ui/button/button.svelte';
	import { isMobile } from '$lib/stores/media-query';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import type { Snippet } from 'svelte';
	import Activity from '@lucide/svelte/icons/activity';
	import ArrowRight from '@lucide/svelte/icons/arrow-right';

	interface Props {
		events: DetectionEvent[];
		loading?: boolean;
		onEventClick?: (event: DetectionEvent) => void;
	}

	let { events, loading = false, onEventClick }: Props = $props();

	// Snippets declared in the template are typed loosely by svelte-check.
	const snip = (s: unknown) => s as Snippet<[DetectionEvent]>;

	const columns: DataTableColumn<DetectionEvent>[] = [
		{ key: 'severity', header: 'Severity', priority: 1, fold: 'plain', cell: snip(severityCell) },
		{ key: 'time', header: 'Time', priority: 2, fold: 'plain', cell: snip(timeCell) },
		{ key: 'rule', header: 'Rule', main: true, cell: snip(ruleCell) },
		{ key: 'service', header: 'Service', priority: 3, cell: snip(serviceCell) },
	];
</script>

{#snippet severityCell(event: DetectionEvent)}
	<SeverityBadge severity={event.severity} size="sm" />
{/snippet}
{#snippet timeCell(event: DetectionEvent)}
	<span class="text-xs text-muted-foreground"><Timestamp value={event.time} precision="second" /></span>
{/snippet}
{#snippet ruleCell(event: DetectionEvent)}
	<button
		type="button"
		class="block w-full truncate rounded-sm text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		onclick={() => onEventClick?.(event)}
	>
		{event.ruleTitle}
	</button>
{/snippet}
{#snippet serviceCell(event: DetectionEvent)}
	<span class="font-mono text-xs text-muted-foreground">{event.service || '-'}</span>
{/snippet}

<Card>
	<CardHeader class="flex flex-row items-center justify-between space-y-0 pb-3">
		<CardTitle class="text-base font-semibold flex items-center gap-2">
			<Activity class="w-4 h-4 text-primary" />
			Recent security events
		</CardTitle>
		<Button variant="ghost" size="sm" onclick={() => goto('/dashboard/security/detections?category=security')}>
			View all
			<ArrowRight class="w-3.5 h-3.5 ml-1" />
		</Button>
	</CardHeader>
	<CardContent class="p-0">
		{#if loading}
			<div class="flex items-center justify-center py-8 text-muted-foreground">
				<span class="text-sm">Loading events</span>
			</div>
		{:else if events.length === 0}
			<div class="flex flex-col items-center justify-center py-8 text-muted-foreground">
				<Activity class="w-8 h-8 mb-2 opacity-50" />
				<span class="text-sm">No recent events</span>
			</div>
		{:else if $isMobile}
			<ul data-testid="recent-events-list">
				{#each events.slice(0, 8) as event}
					<li class="border-b last:border-0">
						<button
							type="button"
							class="block w-full px-4 py-3 text-left hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
							onclick={() => onEventClick?.(event)}
						>
							<span class="flex items-start justify-between gap-2">
								<span class="min-w-0 text-sm font-medium leading-snug">{event.ruleTitle}</span>
								<SeverityBadge severity={event.severity} size="sm" />
							</span>
							<span class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
								<span><Timestamp value={event.time} precision="second" /></span>
								{#if event.service}
									<span aria-hidden="true">·</span>
									<span class="font-mono">{event.service}</span>
								{/if}
							</span>
						</button>
					</li>
				{/each}
			</ul>
		{:else}
			<div class="px-3 pb-3">
				<DataTable
					label="Recent security events"
					{columns}
					rows={events.slice(0, 8)}
					rowKey={(e: DetectionEvent) => e.id}
					onRowClick={(e: DetectionEvent) => onEventClick?.(e)}
					dense
					framed
				/>
			</div>
		{/if}
	</CardContent>
</Card>
