<script lang="ts">
	// Test stub: exposes the open state, the mode, the span rule and the seed, and can report a save.
	interface Props {
		open: boolean;
		organizationId: string;
		projectId?: string | null;
		seed?: unknown;
		current?: number | null;
		notes?: string[];
		rule?: { id: string; name: string } | null;
		mode?: 'create' | 'edit';
		toastOnSave?: boolean;
		onSaved?: (rule: { id: string; name: string }) => void;
	}
	let {
		open = $bindable(),
		projectId = null,
		seed = undefined,
		current = null,
		notes = [],
		rule = null,
		mode = 'create',
		onSaved,
	}: Props = $props();
</script>

{#if open}
	<div
		data-testid="span-dialog"
		data-rule={rule?.id ?? ''}
		data-mode={mode}
		data-project={projectId ?? ''}
		data-seed={JSON.stringify(seed ?? null)}
		data-current={JSON.stringify(current)}
		data-notes={JSON.stringify(notes)}
	>
		{rule?.name ?? ''}
		<button type="button" onclick={() => onSaved?.({ id: 'new1', name: 'Saved rule' })}>stub save</button>
	</div>
{/if}
