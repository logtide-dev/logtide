<script lang="ts">
  import type { SpanBadgeInfo, BadgeTone } from './span-semantics';

  interface Props {
    badge: SpanBadgeInfo;
  }

  let { badge }: Props = $props();

  const TONES: Record<BadgeTone, string> = {
    info: 'bg-info/[0.16] text-info-text',
    success: 'bg-success/[0.16] text-success-text',
    warning: 'bg-warning/[0.16] text-warning-text',
    critical: 'bg-critical/[0.16] text-critical-text',
    destructive: 'bg-destructive/[0.16] text-destructive-text',
    muted: 'bg-muted-foreground/[0.16] text-muted-foreground',
  };
</script>

<span
  title={badge.title}
  class="inline-flex shrink-0 items-center rounded-[4px] px-1.5 font-mono text-[11px] font-semibold leading-[18px] {TONES[badge.tone]}"
>{badge.label}</span>
