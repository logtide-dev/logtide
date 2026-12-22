import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import SingleStatPanel from './SingleStatPanel.svelte';

const show = (data: Record<string, unknown>) =>
  render(SingleStatPanel, {
    props: { config: { type: 'single_stat', compareWithPrevious: true } as never, data: { trend: 12, unit: 'count', metric: 'total_logs', ...data }, loading: false, error: null },
  });

describe('SingleStatPanel with a figure that is not exact', () => {
  it('shows an exact figure as it is', () => {
    show({ value: 1_260_000 });
    expect(screen.getByText('1.3M')).toBeInTheDocument();
    expect(screen.getByText(/\+12\.0 % vs prev period/)).toBeInTheDocument();
  });

  it('says "about" for an estimate, trend included', () => {
    show({ value: 1_260_000, accuracy: 'estimate' });
    expect(screen.getByText('about 1.3M')).toBeInTheDocument();
    expect(screen.getByText(/about \+12\.0 % vs prev period/)).toBeInTheDocument();
  });

  it('says "at least" for a lower bound, never rounded up, without a trend', () => {
    show({ value: 1_260_000, accuracy: 'lowerBound' });
    expect(screen.getByText('at least 1.2M')).toBeInTheDocument();
    expect(screen.queryByText(/vs prev period/)).toBeNull();
  });

  it('shows no rate that comes from a count that stopped early', () => {
    show({ value: 0, unit: 'percent', metric: 'error_rate', accuracy: 'lowerBound' });
    expect(screen.getByText('not known')).toBeInTheDocument();
    expect(screen.queryByText('0.0%')).toBeNull();
  });
});
