import { describe, it, expect } from 'vitest';
import { sourceHref, travelAnswerHref } from '$lib/components/siem/detections/detections-model';

describe('links of detector detections', () => {
  it('leads to the detector, and to its answer with the user and the places', () => {
    expect(sourceHref('detector', 'd1')).toBe('/dashboard/security/detectors/d1');
    expect(sourceHref('external', 'x')).toBeNull();
    expect(
      travelAnswerHref({
        sourceKind: 'detector',
        ruleId: 'd1',
        matchedFields: { travel_user: 'mario@acme.com', pair: 'it/milan~us/new york' },
      }),
    ).toBe('/dashboard/security/detectors/d1?user=mario%40acme.com&a=it%2Fmilan&b=us%2Fnew+york#decisions');
    expect(travelAnswerHref({ sourceKind: 'sigma', ruleId: 'r', matchedFields: {} })).toBeNull();
  });
});
