import { describe, it, expect } from 'vitest';
import { Turns } from '../../../modules/otlp/grpc/turns.js';

describe('turns', () => {
  it('is empty again after fractional costs are given back', async () => {
    const turns = new Turns(1);
    const first = turns.hold(0.1);
    const second = turns.hold(0.2);
    first();
    second();
    // Over the budget: runs only if nothing at all is counted.
    expect(await turns.take(2, 20)).not.toBeNull();
  });
});
