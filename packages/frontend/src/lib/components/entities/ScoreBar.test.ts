import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/svelte';
import ScoreBar from './ScoreBar.svelte';

const parts = (props: { score: number; threshold: number; max?: number }) => {
  const { container } = render(ScoreBar, props);
  return {
    fill: container.querySelector<HTMLElement>('[data-fill]')!.style.width,
    mark: container.querySelector<HTMLElement>('[data-mark]')?.style.left,
  };
};

describe('ScoreBar', () => {
  it('is full at the threshold on its own', () => {
    expect(parts({ score: 466, threshold: 100 })).toEqual({ fill: '100%', mark: undefined });
  });

  it('is scaled to the highest score around it, with a mark at the threshold', () => {
    expect(parts({ score: 200, threshold: 100, max: 400 })).toEqual({ fill: '50%', mark: '25%' });
  });
});
