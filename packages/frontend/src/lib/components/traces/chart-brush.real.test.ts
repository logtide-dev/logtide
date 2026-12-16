// Real echarts in SSR mode: the brush cursor only sticks when a brush component already exists,
// which a mocked chart cannot show.
import { describe, it, expect } from 'vitest';
import * as echarts from 'echarts';
import { armBrush } from './chart-brush';
import { heatmapOption } from './heatmap-model';
import { volumeOption } from './volume-chart';

const FROM = new Date('2026-01-01T00:00:00.000Z');
const TO = new Date('2026-01-01T03:00:00.000Z');

const armed = (chart: echarts.ECharts) =>
  (chart as any).getModel().getComponent('brush')?.brushOption?.brushType;

function chartWith(option: echarts.EChartsOption) {
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 600, height: 200 });
  chart.setOption(option, true);
  return chart;
}

describe('armBrush on a real chart', () => {
  it('arms the rectangle brush of the heatmap', () => {
    const chart = chartWith(
      heatmapOption({
        data: { bounds: [1, 2], cells: [{ time: FROM.toISOString(), bucket: 1, count: 3, errorCount: 0 }], bucketSeconds: 3600 },
        from: FROM,
        to: TO,
        showErrors: false,
      }) as echarts.EChartsOption
    );
    armBrush(chart, 'rect');
    expect(armed(chart)).toBe('rect');
    chart.dispose();
  });

  it('arms the range brush of the volume chart, again after a redraw that replaces the option', () => {
    const option = volumeOption([{ time: FROM.toISOString(), total: 3, errors: 1 }], 3600) as echarts.EChartsOption;
    const chart = chartWith(option);
    armBrush(chart, 'lineX');
    chart.setOption(option, true);
    armBrush(chart, 'lineX');
    expect(armed(chart)).toBe('lineX');
    chart.dispose();
  });
});
