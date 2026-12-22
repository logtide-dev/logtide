<script lang="ts">
	import Input from '$lib/components/ui/input/input.svelte';
	import Label from '$lib/components/ui/label/label.svelte';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import { MESSAGING_FIELDS, type MessagingTypeId } from './messaging-fields';

	interface Props {
		type: MessagingTypeId;
		values: Record<string, string>;
		isEditing: boolean;
		/** The destination being edited has a saved ntfy token. */
		hasSavedToken: boolean;
		removeToken?: boolean;
		disabled?: boolean;
	}

	let {
		type,
		values = $bindable(),
		isEditing,
		hasSavedToken,
		removeToken = $bindable(false),
		disabled = false,
	}: Props = $props();
</script>

{#each MESSAGING_FIELDS[type] as field (field.key)}
	{@const keeps = isEditing && field.secret && (!field.optional || hasSavedToken)}
	<div class="space-y-2">
		<Label for="messaging-{field.key}">
			{field.label}{field.optional || (isEditing && field.secret) ? '' : ' *'}
		</Label>
		<Input
			id="messaging-{field.key}"
			type={field.secret ? 'password' : 'text'}
			autocomplete="off"
			placeholder={keeps ? 'Leave blank to keep the saved value' : field.placeholder}
			value={values[field.key] ?? ''}
			oninput={(e) => (values = { ...values, [field.key]: (e.currentTarget as HTMLInputElement).value })}
			disabled={disabled || (field.key === 'token' && removeToken)}
		/>
		{#if field.hint}
			<p class="text-xs text-muted-foreground">{field.hint}</p>
		{/if}
	</div>
{/each}

{#if type === 'ntfy' && hasSavedToken}
	<div class="flex items-center gap-2">
		<Checkbox id="messaging-remove-token" bind:checked={removeToken} {disabled} />
		<Label for="messaging-remove-token">Remove the saved token</Label>
	</div>
	<p class="text-xs text-muted-foreground">
		The saved token is only used with the server it was saved for. Type it again if you change the server.
	</p>
{/if}

{#if type === 'jsm'}
	<p class="text-xs text-muted-foreground">
		Alerts open and close like PagerDuty incidents. Single detections and repeated errors are not sent.
	</p>
	<p class="text-xs text-muted-foreground">Testing creates and immediately closes a low priority alert.</p>
{/if}
