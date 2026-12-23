<!-- The case at a glance, every line of it changed where it is read. -->
<script lang="ts">
	import type { IncidentListItem, IncidentStatus, OrganizationMemberWithUser } from '@logtide/shared';
	import { SelectField } from '$lib/components/ui/select';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import AssigneePicker from './AssigneePicker.svelte';
	import CaseFieldsPanel from './CaseFieldsPanel.svelte';
	import { availableActions, buildTraceUrl, formatIncidentDuration, INCIDENT_STATUS_LABEL, incidentLastEventAt } from './incident-model';

	interface Props {
		incident: IncidentListItem;
		organizationId: string;
		members: OrganizationMemberWithUser[];
		busy: boolean;
		/** Resolves when the change went through or was refused. */
		onStatus: (status: IncidentStatus) => Promise<unknown> | void;
		onAssign: (userId: string | null) => void;
		onUpdated: (incident: IncidentListItem) => void;
	}

	let { incident, organizationId, members, busy, onStatus, onAssign, onUpdated }: Props = $props();

	/** Where it can go from here: the same moves as the buttons of the page. */
	const statuses = $derived.by(() => {
		const can = availableActions(incident);
		const next: IncidentStatus[] = [incident.status];
		if (incident.mergedIntoIncidentId) return next;
		if (can.reopen) next.push('open');
		if (can.acknowledge) next.push('investigating');
		if (can.resolve) next.push('resolved');
		if (can.falsePositive) next.push('false_positive');
		return next;
	});
	// The field keeps what was picked: a refused move draws it again.
	let refused = $state(0);

	async function change(value: string) {
		await onStatus(value as IncidentStatus);
		if (incident.status !== value) refused++;
	}
	const LABEL = 'text-muted-foreground';
</script>

<section aria-label="Case" class="rounded-lg border bg-card p-4">
	<h2 class="mb-3 text-sm font-semibold">Case</h2>
	<div class="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 text-sm">
		<span class={LABEL}>Status</span>
		{#key refused}
			<SelectField
				size="sm"
				class="w-full max-md:h-11"
				aria-label="Status"
				value={incident.status}
				disabled={busy || statuses.length === 1}
				options={statuses.map((s) => ({ value: s, label: INCIDENT_STATUS_LABEL[s] ?? s }))}
				onValueChange={change}
			/>
		{/key}
		<span class={LABEL}>Assignee</span>
		<!-- The look of the other fields of the card, which are selects. -->
		<div
			class="min-w-0 [&>button>svg:last-child]:ml-auto [&>button]:h-8 [&>button]:w-full [&>button]:border-input [&>button]:bg-background [&>button]:px-2 [&>button]:text-xs [&>button]:font-normal max-md:[&>button]:h-11"
		>
			<AssigneePicker {members} value={incident.assigneeId} disabled={busy} onChange={onAssign} />
		</div>
		<CaseFieldsPanel {incident} {organizationId} {onUpdated} />
	</div>
	<dl class="mt-3 grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t pt-3 text-sm">
		<dt class={LABEL}>Created</dt>
		<dd><Timestamp value={incident.createdAt} precision="minute" showZone /></dd>
		<dt class={LABEL}>Last event</dt>
		<dd><Timestamp value={incidentLastEventAt(incident)} precision="minute" showZone /></dd>
		{#if incident.resolvedAt}
			<dt class={LABEL}>Resolved</dt>
			<dd><Timestamp value={incident.resolvedAt} precision="minute" showZone /></dd>
		{/if}
		<dt class={LABEL}>Duration</dt>
		<dd>{formatIncidentDuration(incident.createdAt, incident.resolvedAt)}</dd>
		<dt class={LABEL}>Project</dt>
		<dd class="break-words">{incident.project?.name ?? 'All projects'}</dd>
		{#if incident.traceId}
			<dt class={LABEL}>Trace</dt>
			<dd>
				<a class="break-all font-mono text-xs text-primary-text hover:underline" href={buildTraceUrl(incident.traceId, incident.projectId)}>
					{incident.traceId}
				</a>
			</dd>
		{/if}
	</dl>
</section>
