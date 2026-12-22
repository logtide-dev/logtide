<script lang="ts">
	import type { IncidentListItem } from '@logtide/shared';
	import Button from '$lib/components/ui/button/button.svelte';
	import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import MoreVertical from '@lucide/svelte/icons/more-vertical';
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
</script>

<div class="flex flex-wrap items-center gap-2 max-md:w-full">
	{#if actions.acknowledge}
		<Button class="max-md:flex-1" onclick={onAcknowledge} disabled={busy}>Acknowledge</Button>
		{#if actions.resolve}
			<Button variant="outline" class="max-md:flex-1" onclick={onResolve} disabled={busy}>Resolve</Button>
		{/if}
	{:else if actions.resolve}
		<Button class="max-md:flex-1" onclick={onResolve} disabled={busy}>Resolve</Button>
	{/if}
	{#if actions.reopen && !merged}
		<Button class="max-md:flex-1" onclick={onReopen} disabled={busy}>Reopen</Button>
	{/if}

	{#if actions.falsePositive && !merged}
		<Button variant="outline" class="max-md:flex-1" onclick={onFalsePositive} disabled={busy}>Mark false positive</Button>
	{/if}

	{#if logs}
		<Button variant="outline" class="max-md:flex-1" href={logs}>Show logs</Button>
	{/if}

	{#if actions.publishToStatusPage}
		<Button variant="outline" class="max-md:flex-1" onclick={onPublish} disabled={busy}>Publish to status page</Button>
	{/if}

	<DropdownMenu.Root>
		<DropdownMenu.Trigger>
			{#snippet child({ props })}
				<Button {...props} variant="outline" size="icon" aria-label="More actions">
					<MoreVertical class="size-4" aria-hidden="true" />
				</Button>
			{/snippet}
		</DropdownMenu.Trigger>
		<DropdownMenu.Content align="end" class="w-48">
			{#if onEdit && !merged}
				<DropdownMenu.Item class="cursor-pointer" onclick={onEdit}>
					<Pencil class="mr-2 size-4" aria-hidden="true" />
					Edit incident
				</DropdownMenu.Item>
			{/if}
			{#if onMerge && security && !merged}
				<DropdownMenu.Item class="cursor-pointer" onclick={onMerge}>
					<Merge class="mr-2 size-4" aria-hidden="true" />
					Merge with another
				</DropdownMenu.Item>
			{/if}
			{#if actions.exportPdf}
				<DropdownMenu.Item class="cursor-pointer" onclick={onExportPdf}>
					<FileDown class="mr-2 size-4" aria-hidden="true" />
					Export as PDF
				</DropdownMenu.Item>
				<DropdownMenu.Separator />
			{/if}
			<DropdownMenu.Item
				class="cursor-pointer text-destructive-text"
				onclick={() => (confirmDelete = true)}
			>
				<Trash2 class="mr-2 size-4" aria-hidden="true" />
				Delete incident
			</DropdownMenu.Item>
		</DropdownMenu.Content>
	</DropdownMenu.Root>
</div>

<ConfirmDialog
	bind:open={confirmDelete}
	title="Delete incident"
	description={`"${incident.title}" and its timeline will be permanently deleted.`}
	confirmLabel="Delete"
	{busy}
	onConfirm={onDelete}
/>
