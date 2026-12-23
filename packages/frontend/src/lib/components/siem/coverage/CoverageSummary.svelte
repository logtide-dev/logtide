<script lang="ts">
	import type { CoverageSummary } from '@logtide/shared';
	import { COVERAGE_STATES, STATE_STYLE } from './coverage-model';

	interface Props {
		summary: CoverageSummary;
	}

	let { summary }: Props = $props();

	const counts = $derived({
		covered: summary.covered,
		limited: summary.limited,
		available: summary.available,
		not_covered: summary.notCovered,
	});
</script>

<!-- The legend below carries the numbers: the bar is only their picture. -->
<div class="flex h-3 w-full gap-0.5 overflow-hidden rounded-full" aria-hidden="true">
	{#each COVERAGE_STATES as state (state)}
		{#if counts[state] > 0}
			<div class={STATE_STYLE[state].bar} style="flex-grow: {counts[state]}" title="{STATE_STYLE[state].label}: {counts[state]}"></div>
		{/if}
	{/each}
</div>
<ul class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm" aria-label="Techniques by state">
	{#each COVERAGE_STATES as state (state)}
		{@const style = STATE_STYLE[state]}
		<li class="flex items-center gap-1.5" title={style.meaning}>
			<style.icon class="h-4 w-4 {style.mark}" aria-hidden="true" />
			<span>{style.label}</span>
			<span class="font-semibold tabular-nums">{counts[state].toLocaleString('en-US')}</span>
		</li>
	{/each}
</ul>
