<script lang="ts">
	import type { TechniqueCoverage } from '@logtide/shared';
	import ExternalMark from './ExternalMark.svelte';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import { STATE_STYLE, cellLabel, type TacticColumn } from './coverage-model';

	interface Props {
		columns: TacticColumn[];
		onSelect: (technique: TechniqueCoverage) => void;
	}

	let { columns, onSelect }: Props = $props();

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

{#snippet cell(t: TechniqueCoverage)}
	{@const style = STATE_STYLE[t.state]}
	<button
		type="button"
		data-cell
		data-state={t.state}
		class="flex min-h-11 w-full min-w-0 items-start gap-1.5 rounded-md border px-2 py-1.5 text-left text-xs hover:ring-1 hover:ring-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring {style.tile}"
		aria-label={cellLabel(t)}
		title={cellLabel(t)}
		onclick={() => onSelect(t)}
	>
		<style.icon class="mt-px h-3.5 w-3.5 shrink-0 {style.mark}" aria-hidden="true" />
		<span class="min-w-0 flex-1">
			<span class="block break-words font-medium">{t.name}</span>
			<span class="block text-muted-foreground">
				{t.id}{#if t.ruleCount}, {t.ruleCount} {t.ruleCount === 1 ? 'rule' : 'rules'}{/if}{#if t.detections}, {t.detections.toLocaleString('en-US')} det.{/if}
			</span>
			<ExternalMark count={t.externalDetections} />
		</span>
	</button>
{/snippet}

<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- relative: hidden labels inside must scroll with the matrix, not widen the page. -->
<div class="relative flex flex-col gap-3 md:flex-row md:items-start md:overflow-x-auto md:pb-2" onkeydown={onKeydown}>
	{#each columns as column (column.key)}
		<section data-column class="md:w-44 md:shrink-0" aria-labelledby="tactic-{column.key}">
			<h2 id="tactic-{column.key}" class="mb-1 text-sm font-semibold">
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
					{column.name}
					<span class="block text-xs font-normal text-muted-foreground">{column.covered} of {column.total} covered</span>
				</span>
			</h2>
			<ul class="space-y-1 {openColumn === column.key ? '' : 'max-md:hidden'}">
				{#each column.techniques as t (t.id)}
					{@const key = `${column.key}:${t.id}`}
					<li>
						<div class="flex items-stretch gap-1">
							{@render cell(t)}
							{#if t.subtechniques.length}
								<button
									type="button"
									class="shrink-0 rounded-md border border-border px-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-w-11"
									aria-expanded={!!expanded[key]}
									aria-label="Sub-techniques of {t.name}"
									onclick={() => (expanded[key] = !expanded[key])}
								>
									{#if expanded[key]}
										<ChevronDown class="h-3.5 w-3.5" aria-hidden="true" />
									{:else}
										<ChevronRight class="h-3.5 w-3.5" aria-hidden="true" />
									{/if}
								</button>
							{/if}
						</div>
						{#if expanded[key]}
							<ul class="mt-1 space-y-1 border-l-2 border-border pl-2" aria-label="Sub-techniques of {t.name}">
								{#each t.subtechniques as sub (sub.id)}
									<li>{@render cell(sub)}</li>
								{/each}
							</ul>
						{/if}
					</li>
				{:else}
					<li class="text-xs text-muted-foreground">Nothing matches the filters</li>
				{/each}
			</ul>
		</section>
	{/each}
</div>
