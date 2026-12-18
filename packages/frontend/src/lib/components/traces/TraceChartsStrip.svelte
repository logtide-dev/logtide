<script lang="ts">
  import type { LatencyHistogram as LatencyHistogramData, TraceVolumeBucket } from '$lib/api/traces';
  import LatencyHistogram from './LatencyHistogram.svelte';
  import TraceVolumeChart from './TraceVolumeChart.svelte';

  interface Props {
    volume: { buckets: TraceVolumeBucket[]; loading: boolean; bucketSeconds: number };
    histogram: { data: LatencyHistogramData | null; loading: boolean };
    selection: { minMs: number | null; maxMs: number | null };
    total?: number | null;
    onBrushTime: (range: { from: Date; to: Date } | null) => void;
    onBrushDuration: (range: { minMs: number; maxMs: number | null } | null) => void;
  }

  let { volume, histogram, selection, total = null, onBrushTime, onBrushDuration }: Props = $props();
</script>

<section aria-label="Trace charts" class="rounded-lg border bg-card p-3 text-card-foreground" data-testid="trace-charts-strip">
  <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
    <div class="min-w-0 rounded-md border px-3 pb-1 pt-2">
      <TraceVolumeChart
        buckets={volume.buckets}
        loading={volume.loading}
        bucketSeconds={volume.bucketSeconds}
        {total}
        onBrush={onBrushTime}
      />
    </div>
    <div class="min-w-0 rounded-md border px-3 pb-1 pt-2">
      <LatencyHistogram
        compact
        data={histogram.data}
        loading={histogram.loading}
        {selection}
        onBrush={onBrushDuration}
      />
    </div>
  </div>
</section>
