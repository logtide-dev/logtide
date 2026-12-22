<!-- Where the gaps are: one row for each tactic, in the order of an attack. A click unfolds its techniques. -->
<script lang="ts">
	import type { CoverageRuleInfo, TechniqueCoverage } from '@logtide/shared';
	import ListKeys from '$lib/components/app/ListKeys.svelte';
	import { Button } from '$lib/components/ui/button';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import ExternalMark from './ExternalMark.svelte';
	import {
		STATE_STYLE,
		TACTIC_TEXT,
		cellLabel,
		matchingSubtechniques,
		tacticGroups,
		type CoverageFilter,
		type TacticColumn,
	} from './coverage-model';

	interface Props {
		columns: TacticColumn[];
		rules: Map<string, CoverageRuleInfo>;
		/** Techniques one of the next steps reaches. */
		ready: Set<string>;
		filter: CoverageFilter;
		/** With a filter on, the tactics start unfolded: what it found has to be seen. */
		filtered: boolean;
		onSelect: (technique: TechniqueCoverage) => void;
	}

	let { columns, rules, ready, filter, filtered, onSelect }: Props = $props();

	const GRID = 'grid grid-cols-[minmax(0,1fr)_1rem] items-center gap-x-4 gap-y-2 px-3 md:grid-cols-[minmax(0,1fr)_13rem_6rem_1rem]';
	const FOUND = 20;

	let list = $state<HTMLElement | null>(null);
	let unfolded = $state<Record<string, boolean>>({});
	let whole = $state<Record<string, boolean>>({});

	const n = (value: number) => value.toLocaleString('en-US');
	const detections = (value: number) => `${n(value)} ${value === 1 ? 'detection' : 'detections'}`;
	const total = (list: TechniqueCoverage[]) => list.reduce((sum, t) => sum + t.detections, 0);

	/** The first two rules by name, how many more there are. */
	function ruleText(t: TechniqueCoverage): string {
		const titles = t.ruleIds.map((id) => rules.get(id)?.title).filter((title) => title !== undefined);
		if (titles.length === 0) return '';
		const more = titles.length - 2;
		return titles.slice(0, 2).join(', ') + (more > 0 ? ` and ${n(more)} more` : '');
	}
</script>

{#snippet row(t: TechniqueCoverage, sub = false)}
	{@const style = STATE_STYLE[t.state]}
	{@const named = t.state === 'covered' || t.state === 'limited' ? ruleText(t) : ''}
	<li>
		<button
			type="button"
			data-list-row
			data-list-open
			data-state={t.state}
			aria-label={cellLabel(t)}
			class="flex w-full min-w-0 items-center gap-3 py-1.5 pr-3 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11 {sub ? 'pl-12' : 'pl-6'}"
			onclick={() => onSelect(t)}
		>
			<style.icon class="size-4 shrink-0 {style.mark}" aria-hidden="true" />
			<span class="min-w-0 flex-1">
				<span class="flex min-w-0 flex-wrap items-baseline gap-x-2">
					<span class="min-w-0 [overflow-wrap:anywhere]">{t.name}</span>
					<span class="font-mono text-xs text-muted-foreground">{t.id}</span>
					{#if t.detections}<span class="text-xs tabular-nums text-muted-foreground md:hidden">{detections(t.detections)}</span>{/if}
				</span>
				{#if named}<span class="block truncate text-xs text-muted-foreground" title={named}>{t.state === 'limited' ? 'Limited: ' : ''}{named}</span>{/if}
				<ExternalMark count={t.externalDetections} />
			</span>
			{#if t.detections}<span class="shrink-0 text-xs tabular-nums text-muted-foreground max-md:hidden">{detections(t.detections)}</span>{/if}
			<ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
		</button>
		{#if filtered && !sub}
			{@const subs = matchingSubtechniques(t, filter)}
			{#if subs.length}
				<ul aria-label="Sub-techniques of {t.name}">
					{#each subs as s (s.id)}{@render row(s, true)}{/each}
				</ul>
			{/if}
		{/if}
	</li>
{/snippet}

{#snippet group(title: string, techniques: TechniqueCoverage[])}
	{#if techniques.length}
		<h4 class="px-6 pb-1 pt-3 text-xs font-medium text-muted-foreground">{title}</h4>
		<ul>{#each techniques as t (t.id)}{@render row(t)}{/each}</ul>
	{/if}
{/snippet}

<ListKeys {list} />
<div bind:this={list} class="overflow-hidden rounded-md border">
	<div class="{GRID} h-9 bg-muted text-xs font-medium text-muted-foreground max-md:hidden" aria-hidden="true">
		<span>Tactic</span>
		<span>Techniques covered</span>
		<span class="text-right" title="In the period. One that names several techniques counts in each.">Detections</span>
		<span></span>
	</div>
	{#each columns as column (column.key)}
		{@const open = unfolded[column.key] ?? filtered}
		{@const found = total(column.all)}
		<div class="border-t">
			<h3>
				<button
					type="button"
					id="tactic-{column.key}"
					data-list-row
					data-list-open
					class="{GRID} w-full py-2 text-left text-sm hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
					aria-expanded={open}
					aria-controls="techniques-{column.key}"
					onclick={() => (unfolded[column.key] = !open)}
				>
					<span class="min-w-0">
						<span class="block font-medium">{column.name}</span>
						<span class="block text-xs text-muted-foreground">{TACTIC_TEXT[column.key]}</span>
					</span>
					<span class="flex items-center gap-3 max-md:order-last max-md:col-span-2">
						<span class="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
							<span class="block h-full rounded-full bg-success" style="width: {(column.covered / column.total) * 100}%"></span>
						</span>
						<span class="w-16 whitespace-nowrap text-right tabular-nums">{n(column.covered)} of {n(column.total)}<span class="sr-only"> covered</span></span>
					</span>
					<span class="whitespace-nowrap text-right tabular-nums max-md:order-last max-md:col-span-2 max-md:text-left max-md:text-xs max-md:text-muted-foreground {found ? '' : 'text-muted-foreground max-md:hidden'}">
						{n(found)}<span class="md:sr-only">&nbsp;{found === 1 ? 'detection' : 'detections'}</span>
					</span>
					<ChevronRight class="size-4 text-muted-foreground transition-transform motion-reduce:transition-none {open ? 'rotate-90' : ''}" aria-hidden="true" />
				</button>
			</h3>
			{#if open}
				{@const groups = tacticGroups(column.techniques, ready)}
				{@const few = filtered ? FOUND : 0}
				{@const rest = whole[column.key] ? groups.rest : groups.rest.slice(0, few)}
				{@const hidden = groups.rest.length - rest.length}
				<div id="techniques-{column.key}" class="border-t bg-muted/20 pb-2">
					{@render group('What your rules look for', groups.now)}
					{@render group('Could be covered with rules that exist', groups.soon)}
					{@render group(groups.now.length || groups.soon.length ? 'The rest' : 'Not covered', rest)}
					{#if groups.now.length === 0 && groups.soon.length === 0 && rest.length === 0}
						<p class="px-6 pt-3 text-sm text-muted-foreground">No rule of yours looks for these techniques yet.</p>
					{/if}
					{#if hidden > 0}
						<Button variant="ghost" size="sm" class="ml-3 mt-1 max-md:h-11" onclick={() => (whole[column.key] = true)}>
							{groups.rest.length === column.techniques.length && rest.length === 0 ? `Show all ${n(hidden)}` : `Show ${n(hidden)} more`}
						</Button>
					{/if}
				</div>
			{/if}
		</div>
	{/each}
</div>
