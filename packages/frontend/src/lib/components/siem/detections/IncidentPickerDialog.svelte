<script lang="ts">
	import { untrack } from 'svelte';
	import type { IncidentListItem } from '@logtide/shared';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import { incidentsAPI } from '$lib/api/incidents';
	import { incidentLastEventAt } from '$lib/components/siem/incidents/incident-model';
	import { count } from './detections-model';

	interface Props {
		open: boolean;
		organizationId: string;
		/** The incident the dialog was opened from. */
		excludeId?: string;
		heading: string;
		description: string;
		submitLabel: string;
		onPick: (incident: IncidentListItem) => Promise<void>;
	}

	let {
		open = $bindable(false),
		organizationId,
		excludeId,
		heading,
		description,
		submitLabel,
		onPick,
	}: Props = $props();

	const LIMIT = 100;
	const uid = $props.id();

	let incidents = $state<IncidentListItem[]>([]);
	let total = $state(0);
	let loading = $state(false);
	let loadError = $state('');
	let error = $state('');
	let search = $state('');
	let chosen = $state('');
	let submitting = $state(false);
	let seq = 0;

	async function load() {
		const mine = ++seq;
		loading = true;
		loadError = '';
		try {
			const result = await incidentsAPI.list({
				organizationId,
				source: ['sigma', 'manual'],
				status: ['open', 'investigating'],
				limit: LIMIT,
			});
			if (mine !== seq) return;
			incidents = result.incidents.filter((i) => i.id !== excludeId);
			total = result.total;
		} catch (e) {
			if (mine === seq) loadError = e instanceof Error ? e.message : 'Could not load the incidents';
		} finally {
			if (mine === seq) loading = false;
		}
	}

	$effect(() => {
		if (!open) return;
		untrack(() => {
			search = '';
			chosen = '';
			error = '';
			void load();
		});
	});

	const shown = $derived.by(() => {
		const q = search.trim().toLowerCase();
		return q ? incidents.filter((i) => i.title.toLowerCase().includes(q)) : incidents;
	});
	const picked = $derived(incidents.find((i) => i.id === chosen));

	async function submit() {
		if (!picked || submitting) return;
		submitting = true;
		error = '';
		try {
			await onPick(picked);
			open = false;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Could not complete the action';
		} finally {
			submitting = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="max-w-xl">
		<Dialog.Header>
			<Dialog.Title>{heading}</Dialog.Title>
			<Dialog.Description>{description}</Dialog.Description>
		</Dialog.Header>
		<Input type="search" aria-label="Search incidents by title" placeholder="Search by title" bind:value={search} />
		<div class="max-h-[40vh] overflow-y-auto">
			{#if loading}
				<p class="py-6 text-center text-sm text-muted-foreground" role="status">Loading incidents</p>
			{:else if loadError}
				<div class="space-y-2 py-4 text-center">
					<p role="alert" class="text-sm text-destructive-text">{loadError}</p>
					<Button variant="outline" size="sm" onclick={load}>Retry</Button>
				</div>
			{:else if shown.length === 0}
				<p class="py-6 text-center text-sm text-muted-foreground">No open security incidents found</p>
			{:else}
				<fieldset class="space-y-1">
					<legend class="sr-only">Incident</legend>
					{#each shown as incident (incident.id)}
						<label class="flex cursor-pointer items-start gap-3 rounded-md border p-2 text-sm hover:bg-muted/50">
							<input type="radio" class="mt-1" name="{uid}-incident" value={incident.id} bind:group={chosen} />
							<span class="min-w-0 flex-1">
								<span class="block break-words font-medium">{incident.title}</span>
								{#if incident.riskAccount}<span class="block break-all text-xs">Account {incident.riskAccount.name}</span>{/if}
								<span class="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
									<SeverityBadge kind="severity" value={incident.severity} />
									<span>{count(incident.detectionCount, 'detection')}</span>
									<span>Last event <Timestamp value={incidentLastEventAt(incident)} relative /></span>
								</span>
							</span>
						</label>
					{/each}
				</fieldset>
			{/if}
		</div>
		{#if total > LIMIT}
			<p class="text-xs text-muted-foreground">Only the {LIMIT} incidents with the latest events are listed.</p>
		{/if}
		{#if error}<p role="alert" class="text-sm text-destructive-text">{error}</p>{/if}
		<Dialog.Footer class="gap-2">
			<Button variant="outline" onclick={() => (open = false)} disabled={submitting}>Cancel</Button>
			<Button onclick={submit} disabled={!picked || submitting}>
				{#if submitting}<Spinner size="sm" class="mr-2" />{/if}
				{submitLabel}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
