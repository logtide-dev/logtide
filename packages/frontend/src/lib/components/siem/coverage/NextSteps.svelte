<!-- What is worth doing next, the greatest effect first. Each step has one button. -->
<script lang="ts">
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import { Button } from '$lib/components/ui/button';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import Package from '@lucide/svelte/icons/package';
	import ArrowUpFromLine from '@lucide/svelte/icons/arrow-up-from-line';
	import Power from '@lucide/svelte/icons/power';
	import Download from '@lucide/svelte/icons/download';
	import Plug from '@lucide/svelte/icons/plug';
	import Send from '@lucide/svelte/icons/send';
	import type { Snippet } from 'svelte';
	import type { CoverageStep } from './coverage-steps';

	interface Props {
		/** Null while they are being worked out. */
		steps: CoverageStep[] | null;
		/** Owners and admins act; members only read. */
		canManage: boolean;
		/** Something could not be asked. */
		partial: boolean;
		onRetry: () => void;
		onAct: (step: CoverageStep) => void;
	}

	let { steps, canManage, partial, onRetry, onAct }: Props = $props();

	const FEW = 3;
	const ICONS = { promote: ArrowUpFromLine, turn_on: Power, pack: Package, sigmahq: Download, source: Plug, send: Send };

	let all = $state(false);
	const shown = $derived(all ? (steps ?? []) : (steps ?? []).slice(0, FEW));
	const more = $derived((steps?.length ?? 0) - FEW);
	const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'technique' : 'techniques'}`;
	// svelte-check sees two copies of the Snippet type.
	const asSnippet = (s: unknown) => s as Snippet;
</script>

{#snippet heading()}<h2 class="font-medium">What to do next</h2>{/snippet}
{#snippet controls()}
	<Button variant="ghost" size="sm" class="max-md:h-11" aria-expanded={all} onclick={() => (all = !all)}>
		{all ? 'Show less' : `Show ${more.toLocaleString('en-US')} more`}
	</Button>
{/snippet}

<ListPanel
	label="What to do next"
	heading={asSnippet(heading)}
	note={canManage ? 'Greatest effect first' : 'Only owners and admins can change rules'}
	controls={more > 0 ? asSnippet(controls) : undefined}
>
	<!-- Room for three steps from the start, so that the list below does not move when they arrive. -->
	<div class="md:min-h-48" aria-busy={!steps}>
		{#if !steps}
			<span role="status" class="sr-only">Looking at your rules and logs</span>
			{#each [1, 2, 3] as row (row)}
				<div class="flex h-16 items-center gap-3 px-1 max-md:h-36">
					<Skeleton height="1.25rem" width="1.25rem" />
					<div class="flex-1 space-y-2">
						<Skeleton class="max-w-xs" height="1rem" width="100%" />
						<Skeleton class="max-w-lg" height="0.75rem" width="100%" />
					</div>
				</div>
			{/each}
		{:else}
			<ul class="divide-y divide-border">
				{#each shown as step (step.id)}
					{@const Icon = ICONS[step.kind]}
					<li class="flex min-h-16 flex-wrap items-center gap-x-3 gap-y-2 px-1 py-2">
						<Icon class="size-5 shrink-0 text-muted-foreground max-md:self-start" aria-hidden="true" />
						<div class="min-w-0 flex-1">
							<h3 class="text-sm font-medium [overflow-wrap:anywhere]">{step.title}</h3>
							<p class="text-xs text-muted-foreground [overflow-wrap:anywhere]">{step.text}</p>
						</div>
						<p class="whitespace-nowrap text-sm font-medium tabular-nums max-md:basis-full max-md:pl-8" title="Techniques not covered yet that these rules look for. One can count in more than one step.">
							{count(step.techniques.length)}
						</p>
						{#if step.kind === 'send'}
							<Button variant="outline" size="sm" class="w-44 max-md:h-11 max-md:w-full" href={step.href} aria-label="{step.action}: {step.title}">{step.action}</Button>
						{:else if canManage}
							<Button variant="outline" size="sm" class="w-44 max-md:h-11 max-md:w-full" aria-label="{step.action}: {step.title}" onclick={() => onAct(step)}>{step.action}</Button>
						{/if}
					</li>
				{/each}
			</ul>
			{#if steps.length < FEW}
				<p class="px-1 py-3 text-sm text-muted-foreground {steps.length > 0 ? 'border-t' : ''}">
					{steps.length === 0
						? 'Nothing to suggest with the rules and logs you have today. LogTide looks again when either changes.'
						: 'Nothing else to suggest today.'}
				</p>
			{/if}
		{/if}
	</div>
	{#if partial}
		<div class="flex flex-wrap items-center gap-2 px-1 pt-2 text-sm text-muted-foreground" role="status">
			Not everything could be looked at, so there may be more.
			<Button variant="ghost" size="sm" class="max-md:h-11" onclick={onRetry}>Look again</Button>
		</div>
	{/if}
</ListPanel>
