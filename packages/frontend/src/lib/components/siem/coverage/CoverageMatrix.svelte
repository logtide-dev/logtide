<script lang="ts">
	import ListKeys from '$lib/components/app/ListKeys.svelte';
	import type { CoverageRuleInfo, TechniqueCoverage } from '@logtide/shared';
	import ExternalMark from './ExternalMark.svelte';
	import MoveHorizontal from '@lucide/svelte/icons/move-horizontal';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import { SHADES, STATE_STYLE, cellLabel, coveringRules, shadeOf, type TacticColumn } from './coverage-model';

	interface Props {
		columns: TacticColumn[];
		rules: Map<string, CoverageRuleInfo>;
		onSelect: (technique: TechniqueCoverage) => void;
		/** Techniques whose sub-techniques start unfolded. */
		unfolded?: (technique: TechniqueCoverage) => boolean;
	}

	let { columns, rules, onSelect, unfolded = () => false }: Props = $props();

	let matrix = $state<HTMLElement | null>(null);
	let expanded = $state<Record<string, boolean>>({});
	// Small screens show one tactic open at a time, by its own button.
	let openColumn = $state<string | null>(null);

	// Arrows move between cells: up and down in a tactic, left and right across them.
	function onKeydown(event: KeyboardEvent) {
		const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-cell]');
		if (!cell) return;
		const root = event.currentTarget as HTMLElement;
		const groups = [...root.querySelectorAll<HTMLElement>('[data-column]')].map((column) => [
			...column.querySelectorAll<HTMLElement>('[data-cell]'),
		]);
		const x = groups.findIndex((cells) => cells.includes(cell));
		if (x < 0) return;
		const y = groups[x].indexOf(cell);

		let next: HTMLElement | undefined;
		if (event.key === 'ArrowDown') next = groups[x][y + 1];
		else if (event.key === 'ArrowUp') next = groups[x][y - 1];
		else if (event.key === 'Home') next = groups[x][0];
		else if (event.key === 'End') next = groups[x].at(-1);
		else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
			const step = event.key === 'ArrowRight' ? 1 : -1;
			let i = x + step;
			while (groups[i] && groups[i].length === 0) i += step;
			next = groups[i]?.[Math.min(y, groups[i].length - 1)];
		} else return;

		event.preventDefault();
		next?.focus();
	}
</script>

{#snippet cell(t: TechniqueCoverage, key?: string)}
	{@const style = STATE_STYLE[t.state]}
	{@const quiet = t.state === 'not_covered'}
	{@const covering = t.state === 'covered' ? coveringRules(t, rules) : 0}
	{@const open = key !== undefined && (expanded[key] ?? unfolded(t))}
	<div class="rounded-md border {t.state === 'covered' ? shadeOf(covering).tile : 'border-transparent'}">
		<button
			type="button"
			data-cell
			data-list-row
			data-list-open
			data-state={t.state}
			class="flex w-full min-w-0 items-start gap-1.5 rounded-md px-2 py-1 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11 md:scroll-mt-14"
			aria-label={cellLabel(t)}
			title={cellLabel(t)}
			onclick={() => onSelect(t)}
		>
			{#if quiet}
				<span class="w-3.5 shrink-0"></span>
			{:else}
				<style.icon class="mt-px h-3.5 w-3.5 shrink-0 {style.mark}" aria-hidden="true" />
			{/if}
			<span class="min-w-0 flex-1">
				<span class="block break-words {quiet ? 'text-muted-foreground' : 'font-medium'}">{t.name}</span>
				{#if !quiet || t.detections}
					{@const count = covering || t.ruleCount}
					<span class="block text-foreground/80">
						{t.id}{#if count}, {count} {count === 1 ? 'rule' : 'rules'}{/if}{#if t.detections}, {t.detections.toLocaleString('en-US')} det.{/if}
					</span>
				{/if}
				<ExternalMark count={t.externalDetections} />
			</span>
		</button>
		{#if key !== undefined && t.subtechniques.length}
			{@const Chevron = open ? ChevronDown : ChevronRight}
			<button
				type="button"
				class="flex w-full items-center gap-1 rounded-md px-2 pb-1 pl-7 text-left text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11"
				aria-expanded={open}
				aria-label="Sub-techniques of {t.name}"
				onclick={() => (expanded[key] = !open)}
			>
				{t.subtechniques.length} {t.subtechniques.length === 1 ? 'sub-technique' : 'sub-techniques'}
				<Chevron class="h-3 w-3" aria-hidden="true" />
			</button>
			{#if open}
				<ul class="mb-1 ml-3 space-y-0.5 border-l border-border pl-1" aria-label="Sub-techniques of {t.name}">
					{#each t.subtechniques as sub (sub.id)}
						<li>{@render cell(sub)}</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</div>
{/snippet}

<div class="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
	<span>Covered by</span>
	{#each SHADES as shade (shade.from)}
		<span class="inline-flex items-center gap-1.5"><span class="size-3.5 rounded border {shade.tile}" aria-hidden="true"></span>{shade.label}</span>
	{/each}
	{#each ['limited', 'available'] as const as state (state)}
		{@const style = STATE_STYLE[state]}
		<span class="inline-flex items-center gap-1.5" title={style.meaning}><style.icon class="size-3.5 {style.mark}" aria-hidden="true" />{style.label}</span>
	{/each}
</div>
<ListKeys list={matrix} />
<p class="mb-2 flex items-center gap-1.5 text-xs text-muted-foreground max-md:hidden">
	<MoveHorizontal class="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
	{columns.length} tactics side by side: scroll sideways to see them all, or move with the arrow keys.
</p>
<!-- A box of its own, so that the headings of the tactics stay in view while it scrolls both ways. -->
<!-- relative: hidden labels inside must scroll with the matrix, not widen the page. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div bind:this={matrix} class="relative md:max-h-[75vh] md:overflow-auto md:rounded-md md:border" onkeydown={onKeydown}>
	<!-- As tall as the longest tactic, not as the box: a heading sticks only as far as its own column goes. -->
	<div class="flex flex-col divide-border max-md:divide-y md:w-max md:min-w-full md:flex-row md:divide-x">
		{#each columns as column (column.key)}
			<section data-column class="md:w-44 md:shrink-0 md:grow" aria-labelledby="tactic-{column.key}">
				<h2 id="tactic-{column.key}" class="text-sm font-medium md:sticky md:top-0 md:z-10 md:border-b md:bg-muted md:px-2 md:py-1.5">
					<button
						type="button"
						class="flex min-h-11 w-full items-center gap-1 text-left md:hidden"
						aria-expanded={openColumn === column.key}
						onclick={() => (openColumn = openColumn === column.key ? null : column.key)}
					>
						{#if openColumn === column.key}
							<ChevronDown class="h-4 w-4" aria-hidden="true" />
						{:else}
							<ChevronRight class="h-4 w-4" aria-hidden="true" />
						{/if}
						<span class="flex-1">{column.name}</span>
						<span class="font-normal text-muted-foreground">{column.covered} of {column.total} covered</span>
					</button>
					<span class="hidden md:block">
						<span class="block truncate" title={column.name}>{column.name}</span>
						<span class="block text-xs font-normal text-muted-foreground">{column.covered} of {column.total} covered</span>
					</span>
				</h2>
				<ul class="space-y-0.5 max-md:pb-2 md:p-1 {openColumn === column.key ? '' : 'max-md:hidden'}">
					{#each column.techniques as t (t.id)}
						<li>{@render cell(t, `${column.key}:${t.id}`)}</li>
					{:else}
						<li class="px-2 py-1 text-xs text-muted-foreground">Nothing matches</li>
					{/each}
				</ul>
			</section>
		{/each}
	</div>
</div>
