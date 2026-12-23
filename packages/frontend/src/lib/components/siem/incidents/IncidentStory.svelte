<!-- What happened and who is behind it, before anything else. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { IncidentDetectionSummary } from '@logtide/shared';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import EntityChip from '$lib/components/siem/detections/EntityChip.svelte';
	import { SOURCE_LABEL, sourceHref } from '$lib/components/siem/detections/detections-model';
	import GoLink from '$lib/components/app/GoLink.svelte';

	interface Props {
		story: string;
		summary?: IncidentDetectionSummary;
		/** The rule whose detections alone are shown. */
		ruleId?: string;
		onRule: (ruleId: string | undefined) => void;
		/** What else there is to know about where it comes from. */
		notes?: Snippet;
	}

	let { story, summary, ruleId, onRule, notes }: Props = $props();

	const who = $derived(summary?.entities.filter((e) => e.type === 'ip' || e.type === 'user') ?? []);
	const where = $derived([
		...(summary?.entities.filter((e) => e.type === 'host') ?? []),
		...(summary?.services.map((s) => ({ type: 'service' as const, value: s.name, count: s.count })) ?? []),
	]);
</script>

<section aria-label="What happened" class="mb-6 space-y-3 rounded-lg border bg-card p-4">
	<p class="break-words">{story}</p>
	{#if who.length > 0 || where.length > 0}
		<dl class="grid grid-cols-[4rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-2 text-sm">
			{#each [{ label: 'Who', entities: who }, { label: 'Where', entities: where }].filter((g) => g.entities.length > 0) as g (g.label)}
				<dt class="text-muted-foreground">{g.label}</dt>
				<dd class="flex min-w-0 flex-wrap gap-1.5">
					{#each g.entities as e (`${e.type}:${e.value}`)}<EntityChip entity={e} count={e.count} />{/each}
				</dd>
			{/each}
		</dl>
	{/if}
	{#if summary && summary.rules.length > 0}
		<ul class="divide-y rounded-md border" aria-label="What fired">
			{#each summary.rules as rule (rule.ruleId)}
				{@const href = rule.deleted ? null : sourceHref(rule.sourceKind ?? 'sigma', rule.ruleId)}
				<li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm {ruleId === rule.ruleId ? 'bg-muted/60' : ''}">
					<SeverityBadge kind="severity" value={rule.severity} />
					<button
						type="button"
						class="min-h-6 min-w-0 break-words rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
						aria-pressed={ruleId === rule.ruleId}
						title="Show only the detections of this rule"
						onclick={() => onRule(ruleId === rule.ruleId ? undefined : rule.ruleId)}
					>
						{rule.title}
					</button>
					{#if rule.author}<span class="min-w-0 break-words text-xs text-muted-foreground">Rule by {rule.author}</span>{/if}
					<span class="ml-auto flex items-center gap-3 text-xs">
						<span class="tabular-nums text-muted-foreground">{rule.count.toLocaleString('en-US')} {rule.count === 1 ? 'time' : 'times'}</span>
						{#if href}
							<GoLink class="text-xs" {href}>
								{rule.sourceKind === 'detector' ? 'Open detector' : 'Open rule'}<span class="sr-only"> {rule.title}</span>
							</GoLink>
						{:else}
							<span class="text-muted-foreground">
								{rule.deleted ? (rule.sourceKind === 'detector' ? 'Detector deleted' : 'Rule deleted') : SOURCE_LABEL.external}
							</span>
						{/if}
					</span>
				</li>
			{/each}
		</ul>
	{/if}
	{@render notes?.()}
</section>
