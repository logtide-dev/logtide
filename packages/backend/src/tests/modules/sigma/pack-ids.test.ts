import { describe, expect, it } from 'vitest';
import { isReservedPackSigmaId, RESERVED_PACK_SIGMA_ID_PREFIX } from '../../../modules/sigma/pack-ids.js';

describe('sigma ids reserved for detection packs', () => {
  it('are those starting with the prefix, in any case', () => {
    expect(RESERVED_PACK_SIGMA_ID_PREFIX).toBe('pack-');
    expect(['pack-a-b', 'PACK-a', 'my-pack-a', '', null, undefined].map(isReservedPackSigmaId)).toEqual(
      [true, true, false, false, false, false]
    );
  });
});
