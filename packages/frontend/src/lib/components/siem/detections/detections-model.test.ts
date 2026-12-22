import { describe, it, expect } from 'vitest';
import { detectionsHref, entityText, entityTypeOf, groupKey, groupRef, markMatches, openDetection, parseFilters, periodOf, rowEnd, serializeFilters, withDetection } from './detections-model';

const ref = {
  sigmaRuleId: 'r1', projectId: null, service: 'api', severity: 'high' as const,
  entity: { type: 'ip' as const, value: '2001:db8::1' }, incidentId: null,
  from: '2026-12-22T10:00:00.000Z', to: '2026-12-22T10:05:00.000Z',
};

describe('detection filters in the address', () => {
  it('round trip, keeping the scope parameters', () => {
    const url = new URL('http://x/dashboard/security/detections?project=p1&ruleId=r1&severity=low,high&source=wazuh,detector&entityType=user&entity=a%26b&incident=none&page=3');
    const state = parseFilters(url);
    expect(state).toEqual({
      ruleId: 'r1', source: ['detector', 'wazuh'], test: false, severity: ['high', 'low'], category: [], entity: { type: 'user', value: 'a&b' },
      withoutIncident: true, page: 3,
    });
    const back = serializeFilters(state, url);
    expect(back.searchParams.get('project')).toBe('p1');
    expect(parseFilters(back)).toEqual(state);
  });

  it('ignores what it does not know', () => {
    expect(parseFilters(new URL('http://x/?severity=nope&entityType=planet&entity=x&page=-1'))).toEqual({
      source: [], test: false, severity: [], category: [], withoutIncident: false, page: 1,
    });
  });

  it('builds links', () => {
    expect(detectionsHref({ service: 'a b' })).toBe('/dashboard/security/detections?service=a+b');
    expect(detectionsHref({ test: true, ruleId: 'r1' })).toBe('/dashboard/security/detections?ruleId=r1&test=true');
  });
});

describe('rows', () => {
  it('a row is the same after detections join it, another one in an incident', () => {
    expect(groupKey({ ...ref, to: '2026-12-22T11:00:00.000Z' })).toBe(groupKey(ref));
    expect(groupKey({ ...ref, incidentId: 'i1' })).not.toBe(groupKey(ref));
  });

  it('two detectors are two rows, and each is sent back by its own id', () => {
    const of = (ruleId: string) => ({ ...ref, ruleId, sigmaRuleId: null, sourceKind: 'detector' as const });
    expect(groupKey(of('d1'))).not.toBe(groupKey(of('d2')));
    const group = { ...of('d1'), ruleTitle: 'Travel', category: 'security' as const, count: 1, latestDetectionId: 'x' };
    expect(groupRef(group)).toMatchObject({ ruleId: 'd1' });
  });

  it('ends a millisecond after its newest detection', () => {
    expect(rowEnd(ref)).toBe('2026-12-22T10:05:00.001Z');
  });

  it('a preset period starts from now and has no end of its own', () => {
    expect(periodOf({ kind: 'preset', preset: '24h' }, new Date('2026-12-22T12:00:00.000Z'))).toEqual({
      from: '2026-12-21T12:00:00.000Z',
    });
  });

  it('shortens hidden values', () => {
    expect(entityText('[HASH:0123456789abcdef]')).toBe('hidden value 01234567');
    expect(entityText('bob')).toBe('bob');
  });
});

describe('the open detection', () => {
  it('is in the address, next to the filters, and other filters close it', () => {
    const list = new URL('http://x/dashboard/security/detections?project=p1&severity=high');
    const open = withDetection(list, 'd1');
    expect(open).toBe('/dashboard/security/detections?project=p1&severity=high&detection=d1');
    const url = new URL(open, 'http://x');
    expect(openDetection(url)).toBe('d1');
    expect(withDetection(url, null)).toBe('/dashboard/security/detections?project=p1&severity=high');
    expect(openDetection(serializeFilters({ ...parseFilters(url), page: 2 }, url))).toBeNull();
  });
});

describe('entityTypeOf', () => {
  it.each([
    ['203.0.113.7', 'user', 'ip'],
    ['2001:db8::1', 'host', 'ip'],
    ['ada@example.com', 'ip', 'user'],
    ['web-1', 'host', 'host'],
    ['[HASH:abc123]', 'ip', 'ip'],
  ] as const)('%s with %s chosen is %s', (value, chosen, type) => {
    expect(entityTypeOf(value, chosen)).toBe(type);
  });
});

describe('markMatches', () => {
  const marked = (text: string, fields: Record<string, unknown> | null) => markMatches(text, fields).filter((p) => p.match).map((p) => p.text);

  it('marks the matched values wherever they are, and loses no text', () => {
    const text = 'Failed password for root from 203.0.113.7 port 22 (root)';
    const fields = { user: 'root', src: '203.0.113.7', port: 22 };
    expect(marked(text, fields)).toEqual(['root', '203.0.113.7', 'root']);
    expect(markMatches(text, fields).map((p) => p.text).join('')).toBe(text);
  });

  it('takes values as text, never as a pattern', () => {
    expect(marked('GET /a.*(b)?c', { path: '/a.*(b)?c' })).toEqual(['/a.*(b)?c']);
  });

  it('marks nothing when the whole message is the match, or there are no fields', () => {
    expect(marked('all of it', { message: 'all of it' })).toEqual([]);
    expect(marked('all of it', null)).toEqual([]);
  });
});
