import type { ECharts } from 'echarts';

/**
 * Turns on drag to select. Call it after every setOption: echarts drops the action when the chart has no
 * brush component yet, and an option that replaces the old one resets the cursor.
 */
export function armBrush(chart: ECharts, brushType: 'rect' | 'lineX'): void {
  chart.dispatchAction({
    type: 'takeGlobalCursor',
    key: 'brush',
    brushOption: { brushType, brushMode: 'single' },
  });
}
