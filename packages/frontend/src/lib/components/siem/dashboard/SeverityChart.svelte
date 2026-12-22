<script lang="ts">
	import { Card, CardContent, CardHeader, CardTitle } from '$lib/components/ui/card';
	import type { SeverityDistribution } from '$lib/api/siem';
	import { severityTone } from '$lib/utils/severity';
	import { SEVERITIES } from '@logtide/shared';

	interface Props {
		distribution: SeverityDistribution[] | undefined;
	}

	let { distribution }: Props = $props();

	const LABELS = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', informational: 'Info' } as const;
	const ORDER = ['critical', 'high', 'medium', 'low', 'informational'] as const;

	// One row per severity, worst first, zeros included: the shape stays put.
	const rows = $derived.by(() => {
		const counts = new Map((distribution ?? []).map((d) => [d.severity, d.count]));
		return ORDER.filter((s) => (SEVERITIES as readonly string[]).includes(s)).map((severity) => ({
			severity,
			count: counts.get(severity) ?? 0,
		}));
	});
	const max = $derived(Math.max(1, ...rows.map((r) => r.count)));
	const total = $derived(rows.reduce((sum, r) => sum + r.count, 0));
</script>

<Card class="h-full">
	<CardHeader class="space-y-0 pb-2">
		<CardTitle class="text-sm font-semibold">Detections by severity</CardTitle>
	</CardHeader>
	<CardContent class="pb-3">
		<ul class="space-y-2">
			{#each rows as row (row.severity)}
				<li class="grid grid-cols-[4.5rem_1fr_auto] items-center gap-2 text-sm">
					<span>{LABELS[row.severity]}</span>
					<span class="h-2.5" aria-hidden="true">
						<span
							class="block h-full rounded-r {severityTone(row.severity).dot}"
							style="width: {(row.count / max) * 100}%"
						></span>
					</span>
					<span class="min-w-16 text-right tabular-nums">
						{row.count.toLocaleString('en-US')}
						<span class="text-xs text-muted-foreground">
							{total ? Math.round((row.count / total) * 100) : 0}%
						</span>
					</span>
				</li>
			{/each}
		</ul>
	</CardContent>
</Card>
