<script lang="ts">
	import type { IncidentListItem } from '@logtide/shared';
	import Button from '$lib/components/ui/button/button.svelte';
	import MoreActions from '$lib/components/app/MoreActions.svelte';
	import type { MoreAction } from '$lib/components/app/more-actions';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import FileDown from '@lucide/svelte/icons/file-down';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Merge from '@lucide/svelte/icons/merge';
	import { availableActions, buildIncidentLogsUrl } from './incident-model';

	interface Props {
		incident: IncidentListItem;
		busy: boolean;
		onAcknowledge: () => void;
		onResolve: () => void;
		onReopen: () => void;
		onFalsePositive: () => void;
		onPublish: () => void;
		onExportPdf: () => void;
		onDelete: () => void | Promise<void>;
		onEdit?: () => void;
		onMerge?: () => void;
	}

	let {
		incident,
		busy,
		onAcknowledge,
		onResolve,
		onReopen,
		onFalsePositive,
		onPublish,
		onExportPdf,
		onDelete,
		onEdit,
		onMerge,
	}: Props = $props();

	// A merged incident is a pointer to the other one: nothing more happens to it.
	const merged = $derived(!!incident.mergedIntoIncidentId);
	const actions = $derived(availableActions(incident));
	const security = $derived(incident.source === 'sigma' || incident.source === 'manual');
	const logs = $derived(
		security && (incident.affectedServices?.length || incident.traceId) ? buildIncidentLogsUrl(incident) : null
	);
	let confirmDelete = $state(false);

	const more = $derived.by<MoreAction[]>(() => {
		const list: MoreAction[] = [];
		if (actions.acknowledge && actions.resolve) list.push({ label: 'Resolve', disabled: busy, onSelect: onResolve });
		if (actions.falsePositive && !merged) list.push({ label: 'Mark as false positive', disabled: busy, onSelect: onFalsePositive });
		if (logs) list.push({ label: 'Show logs', href: logs });
		if (actions.publishToStatusPage) list.push({ label: 'Publish to status page', disabled: busy, onSelect: onPublish });
		if (onEdit && !merged) list.push({ label: 'Edit incident', icon: Pencil, onSelect: onEdit });
		if (onMerge && security && !merged) list.push({ label: 'Merge with another', icon: Merge, onSelect: onMerge });
		if (actions.exportPdf) list.push({ label: 'Export as PDF', icon: FileDown, onSelect: onExportPdf });
		list.push({ label: 'Delete incident', icon: Trash2, destructive: true, onSelect: () => (confirmDelete = true) });
		return list;
	});
</script>

<!-- One main action, the next step of the incident; the rest is in the menu. -->
<div class="flex flex-wrap items-center gap-2 max-md:flex-1">
	{#if actions.acknowledge}
		<Button size="sm" class="max-md:h-11 max-md:flex-1" onclick={onAcknowledge} disabled={busy}>Acknowledge</Button>
	{:else if actions.resolve}
		<Button size="sm" class="max-md:h-11 max-md:flex-1" onclick={onResolve} disabled={busy}>Resolve</Button>
	{:else if actions.reopen && !merged}
		<Button size="sm" class="max-md:h-11 max-md:flex-1" onclick={onReopen} disabled={busy}>Reopen</Button>
	{/if}
	<MoreActions actions={more} />
</div>

<ConfirmDialog
	bind:open={confirmDelete}
	title="Delete incident"
	description={`"${incident.title}" and its timeline will be permanently deleted.`}
	confirmLabel="Delete"
	{busy}
	onConfirm={onDelete}
/>
