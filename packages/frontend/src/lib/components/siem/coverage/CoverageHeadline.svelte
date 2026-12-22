<!-- How far are we: one line, its bar, and what the words mean behind a small help. -->
<script lang="ts">
	import type { CoverageResponse } from '@logtide/shared';
	import * as Popover from '$lib/components/ui/popover';
	import { Button } from '$lib/components/ui/button';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import CircleHelp from '@lucide/svelte/icons/circle-help';
	import { COVERAGE_STATES, STATE_STYLE, rulesById, withinReach } from './coverage-model';

	interface Props {
		/** Null while it loads. */
		coverage: CoverageResponse | null;
		onScope: () => void;
	}

	let { coverage, onScope }: Props = $props();

	const n = (value: number) => value.toLocaleString('en-US');
	const reach = $derived(coverage ? withinReach(coverage.techniques, rulesById(coverage.rules)) : 0);
	const counts = $derived({
		covered: coverage?.summary.covered ?? 0,
		limited: coverage?.summary.limited ?? 0,
		available: coverage?.summary.available ?? 0,
		not_covered: coverage?.summary.notCovered ?? 0,
	});
	const percent = $derived(coverage?.summary.total ? (coverage.summary.covered / coverage.summary.total) * 100 : 0);
	let open = $state(false);
</script>

<!-- As tall while it loads as when it is there. -->
<section aria-label="How far you are" class="min-h-32 rounded-lg border bg-card p-4 text-card-foreground max-md:min-h-44" aria-busy={!coverage}>
	{#if coverage}
		<div class="flex items-center gap-1">
			<h2 class="text-lg font-semibold tabular-nums">{n(coverage.summary.covered)} of {n(coverage.summary.total)} techniques covered</h2>
			<Popover.Root bind:open>
				<Popover.Trigger>
					{#snippet child({ props })}
						<Button {...props} variant="ghost" size="icon" class="size-8 shrink-0 text-muted-foreground max-md:size-11" aria-label="What covered means" title="What covered means">
							<CircleHelp class="size-4" aria-hidden="true" />
						</Button>
					{/snippet}
				</Popover.Trigger>
				<Popover.Content align="start" class="w-96 space-y-3 text-sm" aria-label="What covered means">
					<p>
						A technique is one way to attack, from the public ATT&CK list. Covered means at least one rule in production that can match your logs, not that you are protected.
					</p>
					<dl class="space-y-2">
						{#each COVERAGE_STATES as state (state)}
							{@const style = STATE_STYLE[state]}
							<div class="flex gap-2">
								<style.icon class="mt-0.5 size-4 shrink-0 {style.mark}" aria-hidden="true" />
								<div>
									<dt class="font-medium">{style.label}: <span class="tabular-nums">{n(counts[state])}</span></dt>
									<dd class="text-xs text-muted-foreground">{style.meaning}</dd>
								</div>
							</div>
						{/each}
					</dl>
					<Button
						variant="outline"
						size="sm"
						class="max-md:h-11"
						onclick={() => {
							open = false;
							onScope();
						}}
					>
						Choose what counts
					</Button>
				</Popover.Content>
			</Popover.Root>
		</div>
		<!-- The line above says the numbers: the bar is only their picture. -->
		<div class="mt-2 h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
			<div class="h-full rounded-full bg-success" style="width: {percent}%"></div>
		</div>
		<p class="mt-3 text-sm text-muted-foreground">
			Nobody covers all of them.
			{#if reach === 0}
				The ones that matter are those your logs can show. No rule of yours can match the logs you send yet.
			{:else}
				The ones that matter are those your logs can show: today your rules and the logs you send reach {n(reach)}{coverage.summary.covered < reach ? `, and ${n(coverage.summary.covered)} of them ${coverage.summary.covered === 1 ? 'is' : 'are'} covered` : ', all covered'}.
			{/if}
		</p>
	{:else}
		<span role="status" class="sr-only">Loading the coverage</span>
		<Skeleton height="1.75rem" width="16rem" />
		<Skeleton class="mt-3 w-full" height="0.5rem" />
		<Skeleton class="mt-4 max-w-xl" height="1rem" width="100%" />
	{/if}
</section>
