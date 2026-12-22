<script lang="ts">
	import { untrack } from 'svelte';
	import type { Severity } from '@logtide/shared';
	import * as Dialog from '$lib/components/ui/dialog';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Label } from '$lib/components/ui/label';
	import { Textarea } from '$lib/components/ui/textarea';
	import { SelectField } from '$lib/components/ui/select';
	import Spinner from '$lib/components/Spinner.svelte';
	import { severityLabel } from '$lib/utils/severity';
	import { SEVERITY_ORDER } from './detections-model';

	export interface IncidentFormValues {
		title: string;
		description: string;
		/** Empty: take it from the detections. */
		severity: Severity | '';
	}

	interface Props {
		open: boolean;
		heading: string;
		description?: string;
		submitLabel: string;
		/** A new incident may leave everything empty; an existing one keeps a title. */
		optional?: boolean;
		initial?: Partial<IncidentFormValues>;
		onSubmit: (values: IncidentFormValues) => Promise<void>;
	}

	let {
		open = $bindable(false),
		heading,
		description,
		submitLabel,
		optional = false,
		initial,
		onSubmit,
	}: Props = $props();

	const uid = $props.id();
	let title = $state('');
	let text = $state('');
	let severity = $state<Severity | ''>('');
	let submitting = $state(false);
	let error = $state('');

	// Filled when it opens only: a reload behind the dialog keeps what is being typed.
	$effect(() => {
		if (!open) return;
		untrack(() => {
			title = initial?.title ?? '';
			text = initial?.description ?? '';
			severity = initial?.severity ?? '';
			error = '';
		});
	});

	const valid = $derived(optional || title.trim().length > 0);

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		if (!valid || submitting) return;
		submitting = true;
		error = '';
		try {
			await onSubmit({ title: title.trim(), description: text.trim(), severity });
			open = false;
		} catch (e) {
			error = e instanceof Error ? e.message : 'Could not save the incident';
		} finally {
			submitting = false;
		}
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="max-w-xl">
		<Dialog.Header>
			<Dialog.Title>{heading}</Dialog.Title>
			{#if description}<Dialog.Description>{description}</Dialog.Description>{/if}
		</Dialog.Header>
		<form class="space-y-4" onsubmit={submit}>
			<div class="space-y-1">
				<Label for="{uid}-title">Title</Label>
				<Input
					id="{uid}-title"
					maxlength={500}
					bind:value={title}
					placeholder={optional ? 'Written from the detections' : ''}
				/>
			</div>
			<div class="space-y-1">
				<Label for="{uid}-description">Description</Label>
				<Textarea id="{uid}-description" rows={4} maxlength={10000} bind:value={text} />
			</div>
			<div class="space-y-1">
				<Label for="{uid}-severity">Severity</Label>
				<SelectField
					id="{uid}-severity"
					aria-label="Severity"
					class="h-10 w-full"
					value={severity}
					onValueChange={(v) => (severity = v as Severity | '')}
					options={[
						...(optional ? [{ value: '', label: 'Highest of the detections' }] : []),
						...SEVERITY_ORDER.map((s) => ({ value: s, label: severityLabel(s) })),
					]}
				/>
			</div>
			{#if error}<p role="alert" class="text-sm text-destructive-text">{error}</p>{/if}
			<Dialog.Footer class="gap-2">
				<Button type="button" variant="outline" onclick={() => (open = false)} disabled={submitting}>Cancel</Button>
				<Button type="submit" disabled={!valid || submitting}>
					{#if submitting}<Spinner size="sm" class="mr-2" />{/if}
					{submitLabel}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
