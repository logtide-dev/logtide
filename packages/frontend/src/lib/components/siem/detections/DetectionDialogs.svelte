<!-- The two ways to call a detection a false positive: its incident as a whole, or an exception to the rule. -->
<script lang="ts">
	import type { DetectionEvent, DetectionGroup } from '@logtide/shared';
	import AddExceptionDialog from '$lib/components/siem/shared/AddExceptionDialog.svelte';
	import FalsePositiveDialog from '$lib/components/siem/incidents/FalsePositiveDialog.svelte';
	import { prefillFromMatch } from '$lib/components/siem/rules/exception-prefill';
	import { canExcept } from './detection-actions';

	interface Props {
		organizationId: string;
		group: DetectionGroup;
		newest: DetectionEvent | null;
		canManage: boolean;
		test: boolean;
		marking: boolean;
		excepting: boolean;
		onMarked: (exceptions: number) => void;
	}

	let {
		organizationId,
		group,
		newest,
		canManage,
		test,
		marking = $bindable(false),
		excepting = $bindable(false),
		onMarked,
	}: Props = $props();
</script>

{#if group.incidentId}
	<FalsePositiveDialog
		bind:open={marking}
		{organizationId}
		incidentId={group.incidentId}
		canAddExceptions={canManage}
		onDone={(_, exceptions) => onMarked(exceptions)}
	/>
{/if}
{#if newest && canExcept(group, canManage, test)}
	<AddExceptionDialog
		bind:open={excepting}
		{organizationId}
		ruleId={group.ruleId}
		ruleTitle={group.ruleTitle}
		prefill={prefillFromMatch({ service: newest.service, entities: newest.entities ?? (group.entity ? [group.entity] : []) })}
	/>
{/if}
