import type { TraceUrlFilters } from '$lib/utils/trace-filters';
import { groupFilterPatch, parseGroupBy, type GroupDim, type MeasureId, type VizId } from './analyze-model';
import type { HeatmapSelection } from './heatmap-model';

export interface AnalyzeStateInput {
  filters: () => TraceUrlFilters;
  patch: (p: Partial<TraceUrlFilters>) => void;
}

/** Writers of the Analyze tab. The state itself is the URL; this holds no copy of it. */
export function createAnalyzeState(input: AnalyzeStateInput) {
  const dims = $derived(parseGroupBy(input.filters().groupBy));

  return {
    get dims(): GroupDim[] { return dims; },
    get measure(): MeasureId { return input.filters().measure; },
    get viz(): VizId { return input.filters().viz; },

    setGroupBy(next: string[]): void { input.patch({ groupBy: next }); },
    setMeasure(id: MeasureId): void { input.patch({ measure: id }); },
    setViz(id: VizId): void { input.patch({ viz: id }); },

    /** Narrow to a group, leave it out, or narrow and open its spans. A group the grammar cannot express is ignored. */
    applyGroup(mode: 'filter' | 'exclude' | 'view', groupDims: GroupDim[], values: Array<string | null>): void {
      const patch = groupFilterPatch(input.filters(), groupDims, values, mode === 'exclude' ? 'exclude' : 'filter');
      if (!patch) return;
      input.patch(mode === 'view' ? { ...patch, spansOpen: true } : patch);
    },

    /**
     * The filters of a heatmap drag, for one navigation together with the time range (which is scope, not a
     * filter). With the errors view on, the drag opens the error spans it plotted.
     */
    heatmapPatch(sel: HeatmapSelection, errorsOnly = false): Partial<TraceUrlFilters> {
      return {
        minDuration: sel.minMs ?? undefined,
        maxDuration: sel.maxMs ?? undefined,
        spansOpen: true,
        ...(errorsOnly ? { status: 'errors' as const } : {}),
      };
    },
  };
}

export type AnalyzeState = ReturnType<typeof createAnalyzeState>;
