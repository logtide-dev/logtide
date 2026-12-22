<script lang="ts">
	import type { IncidentListItem } from '@logtide/shared';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import { detectionsAPI, DetectionApiError, type DetectionSelection } from '$lib/api/detections';
	import { toastStore } from '$lib/stores/toast';
	import IncidentFormDialog, { type IncidentFormValues } from './IncidentFormDialog.svelte';
	import IncidentPickerDialog from './IncidentPickerDialog.svelte';
	import { count } from './detections-model';

	interface Props {
		/** Which dialog is open. */
		action: 'create' | 'add' | null;
		organizationId: string;
		selection: DetectionSelection;
		/** Set when the detections are taken out of this incident (split). */
		fromIncidentId?: string;
		onDone: (incident: IncidentListItem, action: 'create' | 'add') => void;
	}

	let { action = $bindable(null), organizationId, selection, fromIncidentId, onDone }: Props = $props();

	/** Set when detections are in an open incident and moving them needs a yes. */
	let conflict = $state<{ titles: string[]; retry: () => Promise<void> } | null>(null);

	async function attempt(run: (move: boolean) => Promise<void>) {
		try {
			await run(!!fromIncidentId);
		} catch (e) {
			if (e instanceof DetectionApiError && e.code === 'already_in_incident') {
				const holders = (e.body.incidents ?? []) as { title: string }[];
				conflict = { titles: holders.map((i) => i.title), retry: () => run(true) };
				return;
			}
			throw e;
		}
	}

	// The selection is read when the dialog opens: the list may change behind it.
	let held = $state<DetectionSelection>({});
	$effect.pre(() => {
		if (action && !conflict) held = $state.snapshot(selection) as DetectionSelection;
	});

	function create(values: IncidentFormValues) {
		return attempt(async (move) => {
			const incident = await detectionsAPI.createIncident({
				organizationId,
				...held,
				...(move && { move }),
				...(values.title && { title: values.title }),
				...(values.description && { description: values.description }),
				...(values.severity && { severity: values.severity }),
			});
			toastStore.success('Incident created');
			onDone(incident, 'create');
		});
	}

	function add(target: IncidentListItem) {
		return attempt(async (move) => {
			const result = await detectionsAPI.addToIncident(target.id, organizationId, {
				...held,
				...(move && { move }),
			});
			toastStore.success(
				result.added === 0
					? 'These detections were already in the incident'
					: `${count(result.added, 'detection')} added to the incident`
			);
			onDone(result.incident, 'add');
		});
	}

	async function move() {
		if (!conflict) return;
		try {
			await conflict.retry();
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not move the detections');
			throw e;
		}
		conflict = null;
	}
</script>

<IncidentFormDialog
	bind:open={() => action === 'create', (v) => !v && (action = null)}
	heading={fromIncidentId ? 'Move to a new incident' : 'Create incident'}
	description={fromIncidentId
		? 'The detections leave this incident, and new detections of the same attackers follow them.'
		: 'New detections of the same attackers will join it.'}
	submitLabel="Create incident"
	optional
	onSubmit={create}
/>

<IncidentPickerDialog
	bind:open={() => action === 'add', (v) => !v && (action = null)}
	{organizationId}
	excludeId={fromIncidentId}
	heading={fromIncidentId ? 'Move to another incident' : 'Add to incident'}
	description={fromIncidentId
		? 'The detections leave this incident, and new detections of the same attackers follow them.'
		: 'New detections of the same attackers will join the incident you choose.'}
	submitLabel={fromIncidentId ? 'Move detections' : 'Add detections'}
	onPick={add}
/>

{#if conflict}
	<ConfirmDialog
		bind:open={() => true, (v) => !v && (conflict = null)}
		title="Move detections?"
		description={`Some of these detections are already in an open incident (${conflict.titles.join(', ')}). Moving takes them out of it.`}
		confirmLabel="Move detections"
		destructive={false}
		onConfirm={move}
	/>
{/if}
