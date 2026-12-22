<script lang="ts">
	import { untrack } from 'svelte';
	import * as Popover from '$lib/components/ui/popover';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { sigmaAPI } from '$lib/api/sigma';
	import { detectionsAPI, DetectionApiError } from '$lib/api/detections';

	interface Props {
		organizationId: string;
		ruleId?: string;
		onChange: (ruleId: string | undefined) => void;
	}

	let { organizationId, ruleId, onChange }: Props = $props();

	const LIMIT = 20;
	let open = $state(false);
	let search = $state('');
	let rules = $state<{ id: string; title: string }[]>([]);
	let total = $state(0);
	let loading = $state(false);
	let failed = $state(false);
	/** Names of the rules seen so far, by id. */
	let names = $state<Record<string, string>>({});
	/** Ids that turned out to be of a detector. */
	let detectors = $state<Record<string, boolean>>({});
	let seq = 0;

	// The address carries the id only: the filter shows the name.
	$effect(() => {
		const id = ruleId;
		const org = organizationId;
		if (!id || untrack(() => names[id])) return;
		// The id can be of a Sigma rule, a detector or a rule of a receiver.
		detectionsAPI
			.source(org, id)
			.then(({ kind, title }) => {
				names[id] = title;
				detectors[id] = kind === 'detector';
			})
			.catch((e) => {
				names[id] = e instanceof DetectionApiError && e.status === 404 ? 'Deleted rule' : 'Name not available';
			});
	});

	$effect(() => {
		if (!open) return;
		const q = search.trim();
		const org = organizationId;
		const timer = setTimeout(async () => {
			const mine = ++seq;
			loading = true;
			failed = false;
			try {
				const result = await sigmaAPI.listRules({ organizationId: org, search: q, pageSize: LIMIT });
				if (mine !== seq) return;
				rules = result.rules.map((r) => ({ id: r.id, title: r.title }));
				total = result.total;
				for (const r of rules) names[r.id] = r.title;
			} catch {
				if (mine === seq) failed = true;
			} finally {
				if (mine === seq) loading = false;
			}
		}, q ? 250 : 0);
		return () => clearTimeout(timer);
	});

	function choose(id: string | undefined) {
		open = false;
		onChange(id);
	}
</script>

<Popover.Root bind:open>
	<Popover.Trigger>
		{#snippet child({ props })}
			<Button {...props} variant="outline" size="sm" class="max-w-full gap-2 max-md:h-11 max-md:w-full max-md:justify-start">
				<span class="text-muted-foreground">{ruleId && detectors[ruleId] ? 'Detector:' : 'Rule:'}</span>
				<span class="max-w-[14rem] truncate">{ruleId ? (names[ruleId] ?? 'Loading') : 'Any'}</span>
				<ChevronDown class="size-4 shrink-0 opacity-50 max-md:ml-auto" aria-hidden="true" />
			</Button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content align="start" class="w-80 max-w-[calc(100vw-1.5rem)] space-y-2 p-2">
		<Input type="search" aria-label="Search rules" placeholder="Search rules" bind:value={search} />
		<ul class="max-h-64 overflow-y-auto">
			{#if ruleId}
				<li>
					<button type="button" class="w-full rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent" onclick={() => choose(undefined)}>
						Any rule
					</button>
				</li>
			{/if}
			{#each rules as rule (rule.id)}
				<li>
					<button
						type="button"
						aria-current={rule.id === ruleId}
						class="w-full break-words rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent aria-[current=true]:bg-accent"
						onclick={() => choose(rule.id)}
					>
						{rule.title}
					</button>
				</li>
			{/each}
		</ul>
		<p class="px-2 text-xs text-muted-foreground" role="status">
			{#if loading}
				Loading rules
			{:else if failed}
				Could not load the rules
			{:else if rules.length === 0}
				No rules found
			{:else if total > rules.length}
				Search to see more of the {total.toLocaleString('en-US')} rules
			{/if}
		</p>
	</Popover.Content>
</Popover.Root>
