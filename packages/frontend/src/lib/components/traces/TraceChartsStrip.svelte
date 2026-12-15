<script lang="ts">
  import type { LatencyHistogram as LatencyHistogramData, TraceVolumeBucket } from '$lib/api/traces';
  import LatencyHistogram from './LatencyHistogram.svelte';
  import TraceVolumeChart from './TraceVolumeChart.svelte';

  interface Props {
    volume: { buckets: TraceVolumeBucket[]; loading: boolean; bucketSeconds: number };
    histogram: { data: LatencyHistogramData | null; loading: boolean };
    selection: { minMs: number | null; maxMs: number | null };
    onBrushTime: (range: { from: Date; to: Date } | null) => void;
    onBrushDuration: (range: { minMs: number; maxMs: number | null } | null) => void;
  }

  let { volume, histogram, selection, onBrushTime, onBrushDuration }: Props = $props();
</script>

<div class="grid grid-cols-1 gap-2 md:grid-cols-2" data-testid="trace-charts-strip">
  <div class="min-w-0 rounded-lg border border-border bg-card px-3 py-0.5">
    <TraceVolumeChart
      buckets={volume.buckets}
      loading={volume.loading}
      bucketSeconds={volume.bucketSeconds}
      onBrush={onBrushTime}
    />
  </div>
  <div class="min-w-0 rounded-lg border border-border bg-card px-3 py-0.5">
    <LatencyHistogram
      compact
      data={histogram.data}
      loading={histogram.loading}
      {selection}
      onBrush={onBrushDuration}
    />
  </div>
</div>
