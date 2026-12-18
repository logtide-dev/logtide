<script lang="ts">
  // Test only: drives the sheet's props from state, which a testing-library rerender cannot do without re-proxying them.
  import TracePeekSheet from './TracePeekSheet.svelte';

  let traceId = $state<string | null>('trace-aaaa-1111');
  let spanId = $state<string | null>('s-root');
</script>

<!-- Marked as rows: a click on anything else behind the sheet closes it instead. -->
<button data-span-row onclick={() => (spanId = 's-kid')}>step to kid</button>
<button
  data-span-row
  onclick={() => {
    traceId = null;
    spanId = null;
  }}>close</button
>
<TracePeekSheet {traceId} {spanId} projectId="p1" onClose={() => {}} onOpenFull={() => {}} onStep={() => {}} />
