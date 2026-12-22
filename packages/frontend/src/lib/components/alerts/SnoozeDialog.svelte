<script lang="ts">
	import type { AlertRule } from '$lib/api/alerts';
	import Button from '$lib/components/ui/button/button.svelte';
	import Input from '$lib/components/ui/input/input.svelte';
	import Label from '$lib/components/ui/label/label.svelte';
	import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';

	interface Props {
		open: boolean;
		rule: AlertRule | null;
		onSnooze: (rule: AlertRule, untilIso: string) => void;
	}

	let { open = $bindable(false), rule, onSnooze }: Props = $props();

	const PRESETS: { label: string; hours: number }[] = [
		{ label: '1 hour', hours: 1 },
		{ label: '4 hours', hours: 4 },
		{ label: '24 hours', hours: 24 },
	];

	let until = $state('');
	let error = $state<string | null>(null);

	$effect(() => {
		if (!open) return;
		until = '';
		error = null;
	});

	function snooze(time: number) {
		if (rule) onSnooze(rule, new Date(time).toISOString());
		open = false;
	}

	function snoozeUntil(event: SubmitEvent) {
		event.preventDefault();
		// datetime-local carries no zone: it is read as the viewer's local time.
		const time = until ? new Date(until).getTime() : NaN;
		if (Number.isNaN(time) || time <= Date.now()) {
			error = 'Choose a time in the future';
			return;
		}
		snooze(time);
	}
</script>

<Dialog bind:open>
	<DialogContent class="max-w-sm">
		<DialogHeader>
			<DialogTitle>Snooze alert</DialogTitle>
			<DialogDescription>
				{rule ? `"${rule.name}" notifies nobody until then.` : ''}
			</DialogDescription>
		</DialogHeader>
		<div class="grid grid-cols-3 gap-2" role="group" aria-label="Snooze for">
			{#each PRESETS as preset (preset.hours)}
				<Button
					variant="outline"
					class="max-md:h-11"
					aria-label="Snooze for {preset.label}"
					onclick={() => snooze(Date.now() + preset.hours * 3_600_000)}
				>
					{preset.label}
				</Button>
			{/each}
		</div>
		<form class="space-y-2" onsubmit={snoozeUntil} novalidate>
			<Label for="snooze-until">Or until</Label>
			<div class="flex gap-2">
				<Input
					id="snooze-until"
					type="datetime-local"
					class="min-w-0 flex-1 max-md:h-11"
					bind:value={until}
					aria-invalid={error ? 'true' : undefined}
					aria-describedby={error ? 'snooze-error' : undefined}
				/>
				<Button type="submit" class="max-md:h-11">Snooze</Button>
			</div>
			{#if error}<p id="snooze-error" class="text-xs text-destructive-text" role="alert">{error}</p>{/if}
		</form>
	</DialogContent>
</Dialog>
