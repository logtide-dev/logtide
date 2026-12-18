<script lang="ts">
  import Database from '@lucide/svelte/icons/database';
  import ListEnd from '@lucide/svelte/icons/list-end';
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

{#snippet mark(icon: NonNullable<SpanBadgeInfo['icon']>, size: number)}
  {#if icon.glyph === 'database'}
    <Database size={size} class="shrink-0" aria-hidden="true" />
  {:else if icon.glyph === 'queue'}
    <ListEnd size={size} class="shrink-0" aria-hidden="true" />
  {:else}
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" class="shrink-0" aria-hidden="true"><path d={icon.path} /></svg>
  {/if}
{/snippet}

<!-- Database and messaging badges show only the brand mark. Gen AI (critical tone) keeps its operation label next to it,
     and so does a generic glyph, which says nothing about which system it is. -->
{#if badge.icon && !badge.icon.glyph && badge.tone !== 'critical'}
  <span
    role="img"
    aria-label={badge.icon.title}
    title={badge.icon.title}
    class="inline-flex shrink-0 items-center text-muted-foreground"
  >{@render mark(badge.icon, 14)}</span>
{:else}
  <span
    title={badge.title}
    class="inline-flex shrink-0 items-center gap-1 rounded-[4px] px-1.5 font-mono text-[11px] font-semibold leading-[18px] {TONES[badge.tone]}"
  >{#if badge.icon?.glyph}<span class="inline-flex" aria-hidden="true">{@render mark(badge.icon, 12)}</span>{:else if badge.icon}<span role="img" aria-label={badge.icon.title} class="inline-flex">{@render mark(badge.icon, 12)}</span>{/if}{badge.label}</span>
{/if}
