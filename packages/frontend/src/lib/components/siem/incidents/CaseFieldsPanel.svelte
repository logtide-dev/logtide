<script lang="ts">
	/**
	 * Priority, TLP label and case reference of one incident. Self contained:
	 * it saves through the API and hands the updated incident back.
	 */
	import {
		INCIDENT_EXTERNAL_REF_MAX,
		INCIDENT_PRIORITIES,
		TLP_LEVELS,
		suggestedPriority,
		type IncidentListItem,
		type IncidentPriority,
		type Tlp,
	} from '@logtide/shared';
	import { incidentsAPI, type IncidentPatch } from '$lib/api/incidents';
	import { toastStore } from '$lib/stores/toast';
	import { SelectField } from '$lib/components/ui/select';
	import { Input } from '$lib/components/ui/input';
	import Button from '$lib/components/ui/button/button.svelte';
	import TlpBadge from './TlpBadge.svelte';

	interface Props {
		incident: IncidentListItem;
		organizationId: string;
		onUpdated?: (incident: IncidentListItem) => void;
	}

	let { incident, organizationId, onUpdated }: Props = $props();

	const uid = $props.id();
	let busy = $state(false);
	let reference = $state('');
	// A refresh of the same value must not overwrite what is being typed.
	const stored = $derived(incident.caseReference ?? '');
	$effect(() => {
		reference = stored;
	});

	const priorityOptions = $derived([
		{ value: '', label: `Automatic (${suggestedPriority(incident.severity)})` },
		...INCIDENT_PRIORITIES.map((p) => ({ value: p, label: p })),
	]);
	const tlpOptions = [
		{ value: '', label: 'Not set' },
		...TLP_LEVELS.map((t) => ({ value: t, label: `TLP:${t}` })),
	];
	const referenceLink = $derived(/^https?:\/\/\S+$/i.test(stored) ? stored : null);

	async function save(patch: IncidentPatch) {
		busy = true;
		try {
			onUpdated?.(await incidentsAPI.update(incident.id, organizationId, patch));
		} catch (error) {
			reference = stored;
			toastStore.error(error instanceof Error ? error.message : 'Could not save the change');
		} finally {
			busy = false;
		}
	}

	function saveReference(event: SubmitEvent) {
		event.preventDefault();
		void save({ caseReference: reference.trim() || null });
	}
</script>

<section class="space-y-3" aria-label="Case fields">
	{#if incident.tlp}
		<TlpBadge tlp={incident.tlp} />
	{/if}

	<div class="grid gap-1">
		<span class="text-xs font-medium text-muted-foreground">Priority</span>
		<SelectField
			aria-label="Priority"
			class="w-full"
			disabled={busy}
			value={incident.priority ?? ''}
			options={priorityOptions}
			onValueChange={(v) => void save({ priority: (v || null) as IncidentPriority | null })}
		/>
	</div>

	<div class="grid gap-1">
		<span class="text-xs font-medium text-muted-foreground">TLP</span>
		<SelectField
			aria-label="TLP"
			class="w-full"
			disabled={busy}
			value={incident.tlp ?? ''}
			options={tlpOptions}
			onValueChange={(v) => void save({ tlp: (v || null) as Tlp | null })}
		/>
		{#if incident.tlp === 'RED'}
			<p class="text-xs text-muted-foreground">
				Notifications, exports and reports only say that this incident changed, with a link to it.
			</p>
		{/if}
	</div>

	<form class="grid gap-1" onsubmit={saveReference}>
		<label class="text-xs font-medium text-muted-foreground" for="case-reference-{uid}">Case reference</label>
		<div class="flex gap-2">
			<Input
				id="case-reference-{uid}"
				bind:value={reference}
				maxlength={INCIDENT_EXTERNAL_REF_MAX}
				placeholder="Ticket number or link"
				disabled={busy}
			/>
			<Button type="submit" variant="outline" size="sm" disabled={busy || reference.trim() === stored}>Save</Button>
		</div>
		{#if referenceLink}
			<a class="truncate text-xs underline" href={referenceLink} target="_blank" rel="noopener noreferrer">
				Open the reference
			</a>
		{/if}
	</form>
</section>
