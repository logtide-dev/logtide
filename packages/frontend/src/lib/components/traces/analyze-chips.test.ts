import { describe, it, expect } from 'vitest';
import { parseTraceFilters } from '$lib/utils/trace-filters';
import { activeAnalyzeChips } from './analyze-chips';

const parse = (q: string) => parseTraceFilters(new URL(`http://localhost/dashboard/traces?tab=analyze${q}`));

describe('activeAnalyzeChips', () => {
  it('labels the service as a span service and clears one value at a time', () => {
    const chips = activeAnalyzeChips(parse('&service=api&service=web'));
    expect(chips.map((c) => c.label)).toEqual(['Span service: api', 'Span service: web']);
    expect(chips[0].clear).toEqual({ services: ['web'] });
  });

  it('names span operation, kind, status and duration', () => {
    const chips = activeAnalyzeChips(parse('&operation=GET%20%2Fx&kind=SERVER&status=errors&minDuration=5&maxDuration=9'));
    expect(chips.map((c) => c.label)).toEqual([
      'Span operation: GET /x',
      'Kind: SERVER',
      'Error spans only',
      'Duration: 5 ms to 9 ms',
    ]);
  });

  it('says Without errors for ok, since the span query also takes UNSET', () => {
    expect(activeAnalyzeChips(parse('&status=ok')).map((c) => c.label)).toEqual(['Without errors']);
  });

  it('names an exact span status and clears one at a time', () => {
    const chips = activeAnalyzeChips(parse('&spanStatus=UNSET&spanStatus=OK'));
    expect(chips.map((c) => c.label)).toEqual(['Span status: UNSET', 'Span status: OK']);
    expect(chips[0].clear).toEqual({ spanStatuses: ['OK'] });
  });

  it('gives no chip to the root operation or the Operations scope', () => {
    expect(activeAnalyzeChips(parse('&rootOperation=a&opService=b'))).toEqual([]);
  });
});
