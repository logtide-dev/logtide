import { describe, it, expect } from 'vitest';
import {
  settlePanels,
  PANELS_AT_ONCE,
  PANELS_AT_ONCE_PER_ORGANIZATION,
  PANELS_AT_ONCE_PER_REQUEST,
} from '../../../modules/custom-dashboards/panel-slots.js';

function counter() {
  let running = 0;
  const seen = { most: 0 };
  const read = async (n: number) => {
    seen.most = Math.max(seen.most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 2));
    running--;
    if (n === 3) throw new Error('no');
    return n * 2;
  };
  return { read, seen };
}

const numbers = Array.from({ length: 100 }, (_, i) => i);

describe('panels read at once', () => {
  it('are a few per request, each settled on its own and in order', async () => {
    const { read, seen } = counter();
    const results = await settlePanels('org', numbers, read);
    expect(seen.most).toBe(PANELS_AT_ONCE_PER_REQUEST);
    expect(results).toHaveLength(100);
    expect(results[99]).toEqual({ status: 'fulfilled', value: 198 });
    expect(results[3].status).toBe('rejected');
  });

  it('are bounded for an organization however many requests ask', async () => {
    const { read, seen } = counter();
    await Promise.all(Array.from({ length: 6 }, () => settlePanels('org', numbers.slice(0, 20), read)));
    expect(seen.most).toBe(PANELS_AT_ONCE_PER_ORGANIZATION);
  });

  it('are bounded for all organizations together', async () => {
    const { read, seen } = counter();
    await Promise.all(['a', 'b', 'c', 'd'].map((org) => settlePanels(org, numbers.slice(0, 20), read)));
    expect(seen.most).toBe(PANELS_AT_ONCE);
  });

  it('leave another organization its own share', async () => {
    const { read, seen } = counter();
    await Promise.all(['a', 'b'].map((org) => settlePanels(org, numbers.slice(0, 20), read)));
    expect(seen.most).toBe(2 * PANELS_AT_ONCE_PER_REQUEST);
  });
});
