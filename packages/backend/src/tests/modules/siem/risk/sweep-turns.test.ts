/** A pass of the recovery job that runs out of time leaves the rest to the next one. */
import { describe, expect, it } from 'vitest';
import { limits, sweepRisk } from '../../../../modules/siem/risk/open.js';
import { setup } from '../grouping/helpers.js';
import { enable } from './helpers.js';

describe('turns of the recovery job', () => {
  it('serves every quiet organization within two passes beside ten noisy ones', async () => {
    const orgs: string[] = [];
    for (let i = 0; i < 30; i++) {
      const s = await setup();
      await enable(s);
      orgs.push(s.orgId);
    }
    const noisy = new Set(orgs.filter((_, i) => i % 3 === 0));
    const before = { ...limits };
    let now = 0;
    const passes: string[][] = [];
    // A noisy one takes all of its turn and a long computation more, so that ten of them do not fit
    // in a pass; the others nothing to speak of.
    limits.clock = () => now;
    limits.served = (organizationId, until) => {
      passes[passes.length - 1].push(organizationId);
      now = noisy.has(organizationId) ? until + 5_000 : now + 10;
    };
    try {
      for (let pass = 0; pass < 2; pass++) {
        passes.push([]);
        await sweepRisk(new Date());
      }
      // The first pass ran out of time before the end.
      expect(orgs.filter((o) => !passes[0].includes(o)).length).toBeGreaterThan(0);
      const quiet = orgs.filter((o) => !noisy.has(o));
      const served = new Set(passes.flat());
      expect(quiet.filter((o) => !served.has(o))).toEqual([]);
      // The second pass starts where the first one stopped.
      expect(passes[1][0]).not.toBe(passes[0][0]);
    } finally {
      Object.assign(limits, before);
    }
  }, 120_000);
});
