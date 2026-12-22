<script lang="ts">
	import RadioTower from '@lucide/svelte/icons/radio-tower';

	// What an external tool saw is shown apart from coverage: an icon, a dashed
	// outline and words, never a colour alone.
	let { count }: { count: number } = $props();
</script>

{#if count > 0}
	<span
		data-testid="external-mark"
		class="mt-0.5 inline-flex items-center gap-1 rounded border border-dashed border-foreground/50 px-1 text-xs"
		title="Seen by an external source. It does not count as coverage."
	>
		<RadioTower class="h-3 w-3" aria-hidden="true" />
		<span class="sr-only">Seen by an external source:</span>
		External {count.toLocaleString('en-US')}
	</span>
{/if}
