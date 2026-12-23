<!-- An address, a user, a host or a service, leading to its detections. -->
<script lang="ts">
	import type { DetectionEntityRef } from '@logtide/shared';
	import { detectionsHref, ENTITY_LABEL, entityText } from './detections-model';

	interface Props {
		entity: DetectionEntityRef;
		test?: boolean;
		/** Detections it is in. */
		count?: number;
	}

	let { entity: e, test = false, count }: Props = $props();
</script>

<a
	class="inline-flex min-h-6 max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-9"
	href={detectionsHref(e.type === 'service' ? { service: e.value, test } : { entity: { type: e.type, value: e.value }, test })}
	title="Show only detections of {e.value}"
>
	<span class="text-muted-foreground">{ENTITY_LABEL[e.type]}</span>
	<span class="truncate font-mono">{entityText(e.value)}</span>
	{#if count !== undefined}
		<span class="tabular-nums text-muted-foreground"><span class="sr-only">in </span>{count.toLocaleString('en-US')}<span class="sr-only"> detections</span></span>
	{/if}
</a>
