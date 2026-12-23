<script lang="ts">
	import { Card, CardContent, CardHeader, CardTitle } from '$lib/components/ui/card';
	import type { CoverageSummary as Summary } from '@logtide/shared';
	import CoverageSummary from '$lib/components/siem/coverage/CoverageSummary.svelte';
	import GoLink from '$lib/components/app/GoLink.svelte';

	interface Props {
		summary: Summary | null;
		failed?: boolean;
	}

	let { summary, failed = false }: Props = $props();
</script>

<Card>
	<CardHeader class="flex flex-row flex-wrap items-center justify-between gap-2 space-y-0 pb-2">
		<CardTitle class="text-sm font-semibold">ATT&CK coverage</CardTitle>
		<GoLink href="/dashboard/security/coverage">See what to do next</GoLink>
	</CardHeader>
	<CardContent class="pb-3">
		{#if failed}
			<p class="text-sm text-muted-foreground">Could not load the coverage.</p>
		{:else if !summary}
			<p class="text-sm text-muted-foreground">Loading coverage</p>
		{:else}
			<p class="mb-2 text-sm">
				Covered {summary.covered.toLocaleString('en-US')} of {summary.total.toLocaleString('en-US')} techniques in scope.
				<span class="text-muted-foreground">Covered means at least one rule in production that can match your logs, not that you are protected.</span>
			</p>
			<CoverageSummary {summary} />
		{/if}
	</CardContent>
</Card>
