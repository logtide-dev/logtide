<script lang="ts">
  import CircleDashed from '@lucide/svelte/icons/circle-dashed';
  import FlaskConical from '@lucide/svelte/icons/flask-conical';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import CircleOff from '@lucide/svelte/icons/circle-off';
  import type { DetectorState } from '$lib/api/detectors';
  import { STATE_TEXT } from './detector-text';

  let { state }: { state: DetectorState } = $props();

  const ICONS = { draft: CircleDashed, test: FlaskConical, production: CircleCheck, off: CircleOff };
  const TONES: Record<DetectorState, string> = {
    draft: 'bg-muted text-muted-foreground border-border',
    test: 'bg-warning/15 text-warning-text border-warning/30',
    production: 'bg-success/15 text-success-text border-success/30',
    off: 'bg-muted text-muted-foreground border-border',
  };
  const Icon = $derived(ICONS[state]);
</script>

<span class="inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium {TONES[state]}">
  <Icon class="size-3" aria-hidden="true" />
  {STATE_TEXT[state].label}
</span>
