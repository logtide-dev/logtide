<script lang="ts">
	import type { ErrorGroupStatus } from '$lib/api/exceptions';
	import StateBadge from '$lib/components/app/StateBadge.svelte';

	interface Props {
		status: ErrorGroupStatus;
		size?: 'sm' | 'md';
	}

	let { status, size = 'sm' }: Props = $props();
</script>

<StateBadge state={status} {size} />
