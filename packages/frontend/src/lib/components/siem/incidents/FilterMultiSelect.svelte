<script lang="ts">
	import * as Popover from '$lib/components/ui/popover';
	import FilterChoices from '$lib/components/app/FilterChoices.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';

	interface Option {
		value: string;
		label: string;
		hint?: string;
	}

	interface Props {
		label: string;
		options: Option[];
		selected: string[];
		/** Text shown when nothing is selected. */
		emptyLabel?: string;
		onChange: (next: string[]) => void;
	}

	let { label, options, selected, emptyLabel = 'Any', onChange }: Props = $props();

	const summary = $derived.by(() => {
		if (selected.length === 0) return emptyLabel;
		const names = options.filter((o) => selected.includes(o.value)).map((o) => o.label);
		return names.length <= 2 ? names.join(', ') : `${names.length} selected`;
	});
</script>

<Popover.Root>
	<Popover.Trigger>
		{#snippet child({ props })}
			<Button {...props} variant="outline" size="sm" class="gap-2 max-md:h-11 max-md:w-full max-md:justify-start">
				<span class="text-muted-foreground">{label}:</span>
				<span class="truncate">{summary}</span>
				<ChevronDown class="w-4 h-4 shrink-0 opacity-50 max-md:ml-auto" aria-hidden="true" />
			</Button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content align="start" class="w-52 p-2">
		<FilterChoices {label} {options} {selected} {onChange} />
	</Popover.Content>
</Popover.Root>
