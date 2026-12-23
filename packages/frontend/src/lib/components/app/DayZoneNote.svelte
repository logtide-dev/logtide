<!-- Which days a daily chart counts. Shows nothing for charts that are not daily. -->
<script lang="ts">
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { isUtcDayZone, viewerTimeZone } from '$lib/utils/day-buckets';

  let {
    zone,
    partial = false,
    class: className = '',
  }: { zone?: string | null; partial?: boolean; class?: string } = $props();

  // UTC days shown to someone elsewhere: the data, or an unknown zone, allowed no other.
  const other = $derived.by(() => {
    void $displayPreferences;
    const viewer = viewerTimeZone();
    return zone === 'UTC' && !isUtcDayZone(viewer) ? viewer : null;
  });
</script>

{#if zone}
  <p class="text-xs text-muted-foreground {className}" data-testid="day-zone">
    Days in {zone}{other ? `, not in ${other}` : ''}{partial ? '. The first day is partial.' : ''}
  </p>
{/if}
