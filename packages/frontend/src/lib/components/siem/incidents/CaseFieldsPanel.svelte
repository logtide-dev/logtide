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

<!-- Rows of the grid it is put in: a name, and the field. -->
<div class="contents" role="group" aria-label="Case fields">
	<span class="text-muted-foreground">Priority</span>
	<SelectField
		size="sm"
		aria-label="Priority"
		class="w-full max-md:h-11"
		disabled={busy}
		value={incident.priority ?? ''}
		options={priorityOptions}
		onValueChange={(v) => void save({ priority: (v || null) as IncidentPriority | null })}
	/>

	<span class="text-muted-foreground"><abbr class="no-underline" title="Traffic Light Protocol: who may know about this incident">TLP</abbr></span>
	<SelectField
		size="sm"
		aria-label="TLP"
		class="w-full max-md:h-11"
		disabled={busy}
		value={incident.tlp ?? ''}
		options={tlpOptions}
		onValueChange={(v) => void save({ tlp: (v || null) as Tlp | null })}
	/>
	{#if incident.tlp === 'RED'}
		<p class="col-span-2 text-xs text-muted-foreground">
			Notifications, exports and reports only say that this incident changed, with a link to it.
		</p>
	{/if}

	<label class="text-muted-foreground" for="case-reference-{uid}">Case reference</label>
	<form class="flex min-w-0 gap-2" onsubmit={saveReference}>
		<Input
			id="case-reference-{uid}"
			class="h-8 min-w-0 flex-1 px-2 text-xs max-md:h-11 max-md:text-base"
			bind:value={reference}
			maxlength={INCIDENT_EXTERNAL_REF_MAX}
			placeholder="Ticket number or link"
			disabled={busy}
		/>
		{#if reference.trim() !== stored}
			<Button type="submit" variant="outline" size="sm" class="h-8 px-2 text-xs max-md:h-11" disabled={busy}>Save</Button>
		{/if}
	</form>
	{#if referenceLink}
		<a class="col-start-2 truncate text-xs text-primary-text hover:underline" href={referenceLink} target="_blank" rel="noopener noreferrer">
			Open the reference
		</a>
	{/if}
</div>
