<script lang="ts">
	import { Card, CardContent, CardHeader, CardTitle } from '$lib/components/ui/card';
	import { safeExternalUrl } from './external-link';

	/** Where an incident of an external source comes from. The address is not ours. */
	let { name, url }: { name?: string; url?: string | null } = $props();

	const link = $derived(safeExternalUrl(url));
</script>

<Card>
	<CardHeader class="pb-3">
		<CardTitle class="text-base font-semibold">External source</CardTitle>
	</CardHeader>
	<CardContent class="space-y-2 text-sm">
		<p>{name ?? 'Receiver no longer exists'}</p>
		{#if link}
			<p>
				<a class="break-all text-primary-text hover:underline" href={link} target="_blank" rel="noopener noreferrer nofollow">
					Open in {new URL(link).host}
				</a>
			</p>
		{/if}
	</CardContent>
</Card>
