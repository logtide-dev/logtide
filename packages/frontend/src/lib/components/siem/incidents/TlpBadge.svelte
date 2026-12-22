<script lang="ts">
	import type { Tlp } from '@logtide/shared';

	/** The TLP 2.0 label, always spelled out: colour alone says nothing. */
	let { tlp }: { tlp: Tlp } = $props();

	const TONE: Record<Tlp, string> = {
		RED: 'border-destructive bg-destructive/10 text-destructive-text',
		'AMBER+STRICT': 'border-warning bg-warning/10',
		AMBER: 'border-warning bg-warning/10',
		GREEN: 'border-success bg-success/10',
		CLEAR: 'border-border bg-muted',
	};
</script>

<span class="inline-flex items-center whitespace-nowrap rounded border px-1.5 py-0.5 text-xs font-semibold {TONE[tlp]}">
	TLP:{tlp}
</span>
