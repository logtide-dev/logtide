<!-- Other rows of the same rule in the period of the list: who else, and where else. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import type { DetectionGroup } from '@logtide/shared';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import { detectionsAPI } from '$lib/api/detections';
	import { count, detectionHref, detectionsHref, ENTITY_LABEL, entityText, groupKey, withDetection } from './detections-model';
	import GoLink from '$lib/components/app/GoLink.svelte';

	interface Props {
		group: DetectionGroup;
		organizationId: string;
		test: boolean;
		period: { from: string; to?: string };
		/** The period in words. */
		during?: string;
		/** The rows open their own page, not the list. */
		pages?: boolean;
	}

	let { group, organizationId, test, period, during = 'in the period of the list', pages = false }: Props = $props();

	const SHOWN = 5;
	let rows = $state<DetectionGroup[]>([]);
	let status = $state<'loading' | 'ready' | 'failed'>('loading');
	let seq = 0;

	const key = $derived(groupKey(group));
	$effect(() => {
		void key;
		untrack(() => void load());
	});

	async function load() {
		const mine = ++seq;
		status = 'loading';
		try {
			// One more, because this row is among them.
			const result = await detectionsAPI.groups({ organizationId, ruleIds: [group.ruleId], test, ...period, limit: SHOWN + 1, offset: 0 });
			if (mine !== seq) return;
			rows = result.groups.filter((g) => groupKey(g) !== key).slice(0, SHOWN);
			status = 'ready';
		} catch {
			if (mine === seq) status = 'failed';
		}
	}

	const hrefOf = (g: DetectionGroup) =>
		pages ? detectionHref(g.latestDetectionId) : withDetection(new URL(detectionsHref({ ruleId: g.ruleId, test }), 'http://x'), g.latestDetectionId);
	const entity = $derived(group.entity && group.entity.type !== 'service' ? group.entity : null);
</script>

{#if status === 'loading'}
	<p class="text-sm text-muted-foreground" role="status">Looking for similar detections</p>
{:else if status === 'failed'}
	<p class="text-sm text-muted-foreground">Similar detections could not be loaded.</p>
{:else if rows.length === 0}
	<p class="text-sm text-muted-foreground">Nothing else of this rule {during}.</p>
{:else}
	<ul class="divide-y rounded-md border" aria-label="Similar detections">
		{#each rows as g (groupKey(g))}
			<li>
				<a class="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 text-sm hover:bg-muted" href={hrefOf(g)} data-sveltekit-noscroll={pages ? 'off' : ''}>
					<!-- Who it was is what tells the rows apart: never cut. -->
					<span class="min-w-0 flex-1 break-all">
						{#if g.entity && g.entity.type !== 'service'}
							<span class="text-xs text-muted-foreground">{ENTITY_LABEL[g.entity.type]}</span>
							<span class="font-mono text-xs">{entityText(g.entity.value)}</span>
							{#if g.service !== group.service}<span class="text-xs text-muted-foreground">on {g.service}</span>{/if}
						{:else}
							<span class="font-mono text-xs">{g.service}</span>
						{/if}
					</span>
					{#if g.count > 1}<span class="text-xs tabular-nums text-muted-foreground">{count(g.count, 'time')}</span>{/if}
					<span class="text-xs text-muted-foreground"><Timestamp value={g.to} relative /></span>
				</a>
			</li>
		{/each}
	</ul>
{/if}
<p class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
	<GoLink href={detectionsHref({ ruleId: group.ruleId, test })}>All of this rule</GoLink>
	{#if entity}
		<GoLink class="min-w-0 break-all" href={detectionsHref({ entity, test })}>All of {entityText(entity.value)}</GoLink>
	{/if}
</p>
