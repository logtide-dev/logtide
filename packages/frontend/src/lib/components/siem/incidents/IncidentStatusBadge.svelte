<script lang="ts">
	import type { IncidentStatus } from '$lib/api/siem';
	import StateBadge from '$lib/components/app/StateBadge.svelte';
	import { INCIDENT_STATUS_LABEL, incidentStateKey } from './incident-model';

	interface Props {
		status: IncidentStatus;
		showIcon?: boolean;
		size?: 'sm' | 'md';
	}

	let { status, showIcon = true, size = 'md' }: Props = $props();

	const known = $derived(Object.prototype.hasOwnProperty.call(INCIDENT_STATUS_LABEL, status));
</script>

<StateBadge
	state={known ? incidentStateKey(status) : String(status)}
	label={known ? INCIDENT_STATUS_LABEL[status] : String(status)}
	{showIcon}
	{size}
/>
