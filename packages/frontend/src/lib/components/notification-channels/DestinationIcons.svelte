<!-- Where notifications go, in little room: the marks of the first few, their names in the tooltip. -->
<script lang="ts">
	import type { ChannelDisplayType } from '@logtide/shared';
	import IconTip from '$lib/components/app/IconTip.svelte';
	import DestinationTypeIcon from './DestinationTypeIcon.svelte';
	import { getDestinationType } from './destination-types';

	interface Props {
		destinations: { name: string; type: ChannelDisplayType }[];
		max?: number;
	}

	let { destinations, max = 3 }: Props = $props();

	const first = $derived(destinations.slice(0, max));
	const more = $derived(destinations.length - first.length);
	const names = $derived(destinations.map((d) => `${d.name} (${getDestinationType(d.type).label})`).join(', '));
</script>

<IconTip label={names}>
	{#snippet trigger({ props })}
		<span
			{...props}
			role="img"
			aria-label="Notifies {names}"
			data-testid="destination-icons"
			class="inline-flex items-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		>
			{#each first as destination, i (i)}
				<span aria-hidden="true" class="inline-flex"><DestinationTypeIcon type={destination.type} class="!size-6 [&_svg]:!size-3.5" /></span>
			{/each}
			{#if more > 0}<span class="text-xs tabular-nums text-muted-foreground">+{more}</span>{/if}
		</span>
	{/snippet}
</IconTip>
