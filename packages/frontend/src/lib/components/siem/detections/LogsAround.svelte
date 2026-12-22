<!-- What the same service wrote just before and after a log, with that log in its place. -->
<script lang="ts">
	import { untrack } from 'svelte';
	import type { DetectionEvent } from '@logtide/shared';
	import { logsAPI, type LogContextResponse, type LogEntry } from '$lib/api/logs';
	import { Button } from '$lib/components/ui/button';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import { logLink } from '$lib/components/siem/shared/log-link';

	let { detection: d }: { detection: DetectionEvent } = $props();

	const EACH_SIDE = 5;
	let context = $state.raw<LogContextResponse | null>(null);
	let failed = $state(false);
	let seq = 0;

	async function load() {
		const mine = ++seq;
		failed = false;
		context = null;
		try {
			const found = await logsAPI.getLogContext({
				projectId: d.projectId!,
				time: new Date(d.logTime ?? d.time).toISOString(),
				logId: d.logId,
				before: EACH_SIDE,
				after: EACH_SIDE,
				sameService: true,
			});
			if (mine === seq) context = found;
		} catch {
			if (mine === seq) failed = true;
		}
	}

	const logId = $derived(d.logId);
	$effect(() => {
		void logId;
		untrack(() => void load());
	});

	const rows = $derived.by<{ log: LogEntry; here: boolean }[]>(() => {
		if (!context) return [];
		return [
			...context.before.map((log) => ({ log, here: false })),
			...(context.current ? [{ log: context.current, here: true }] : []),
			...context.after.map((log) => ({ log, here: false })),
		].sort((a, b) => new Date(a.log.time).getTime() - new Date(b.log.time).getTime());
	});
</script>

{#if failed}
	<div class="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
		The logs around it could not be loaded.
		<Button size="sm" variant="outline" onclick={load}>Retry</Button>
	</div>
{:else if !context}
	<div class="h-72 animate-pulse rounded-md bg-muted" role="status" aria-label="Loading the logs around it"></div>
{:else if rows.length === 0}
	<p class="text-sm text-muted-foreground">These logs are no longer stored.</p>
{:else}
	<ol class="divide-y overflow-hidden rounded-md border text-xs" aria-label="Logs around it, oldest first">
		{#each rows as { log, here }, i (log.id ?? i)}
			<li class="flex gap-x-3 gap-y-0.5 px-3 py-1.5 leading-5 max-sm:flex-col {here ? 'bg-warning/10 font-medium' : ''}" aria-current={here ? 'true' : undefined}>
				<span class="shrink-0 text-muted-foreground">
					{#if log.id}
						<a class="hover:text-foreground hover:underline" href={logLink({ logId: log.id, projectId: log.projectId, time: log.time })}><Timestamp value={log.time} /></a>
					{:else}
						<Timestamp value={log.time} />
					{/if}
					<span class="ml-1 inline-block w-12">{log.level}</span>
				</span>
				<span class="line-clamp-2 min-w-0 flex-1 break-all font-mono" title={log.message}>{log.message}</span>
				{#if here}<span class="shrink-0 text-muted-foreground">This one</span>{/if}
			</li>
		{/each}
	</ol>
{/if}
