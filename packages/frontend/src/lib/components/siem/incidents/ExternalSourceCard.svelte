<script lang="ts">
	import { safeExternalUrl } from './external-link';
	import GoLink from '$lib/components/app/GoLink.svelte';

	/** Where an incident of an external source comes from. The address is not ours. */
	let { name, url }: { name?: string; url?: string | null } = $props();

	const link = $derived(safeExternalUrl(url));
</script>

<section aria-label="External source" class="rounded-lg border bg-card p-4">
	<h2 class="mb-3 text-sm font-semibold">External source</h2>
	<div class="space-y-2 text-sm">
		<p>{name ?? 'Receiver no longer exists'}</p>
		{#if link}
			<p>
				<GoLink class="break-all" href={link} target="_blank" rel="noopener noreferrer nofollow">
					Open in {new URL(link).host}
				</GoLink>
			</p>
		{/if}
	</div>
</section>
