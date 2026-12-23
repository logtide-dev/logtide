import { describe, expect, it } from 'vitest';
import { buildPartialSuccess } from '../../../modules/otlp/trace-routes.js';

describe('buildPartialSuccess', () => {
  it('has no message when nothing was rejected', () => {
    expect(buildPartialSuccess(0, 0)).toEqual({ partialSuccess: { rejectedSpans: 0 } });
  });

  it('uses the singular for one span', () => {
    expect(buildPartialSuccess(1, 0).partialSuccess.errorMessage).toBe('1 span with invalid ids');
    expect(buildPartialSuccess(0, 1).partialSuccess.errorMessage).toBe('1 span failed PII masking');
    expect(buildPartialSuccess(0, 0, 3, 1)).toEqual({
      partialSuccess: { rejectedSpans: 3, errorMessage: '1 span with the id and start time of a span of another project, 2 spans not stored' },
    });
    expect(buildPartialSuccess(1, 1)).toEqual({
      partialSuccess: { rejectedSpans: 2, errorMessage: '1 span with invalid ids, 1 span failed PII masking' },
    });
  });

  it('uses the plural for several spans', () => {
    expect(buildPartialSuccess(2, 3)).toEqual({
      partialSuccess: { rejectedSpans: 5, errorMessage: '2 spans with invalid ids, 3 spans failed PII masking' },
    });
  });
});
