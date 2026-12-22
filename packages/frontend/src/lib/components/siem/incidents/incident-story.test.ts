import { describe, it, expect } from 'vitest';
import type { DetectionEvent, IncidentDetectionSummary } from '@logtide/shared';
import { foldTimeline, incidentStory, isListOfRules, spanText, type TimelineEntry } from './incident-model';

const at = (second: number) => new Date(Date.UTC(2026, 11, 22, 22, 5, second)).toISOString();
const detection = (id: string, ruleId: string, second: number): TimelineEntry => ({
  kind: 'detection', id: `d-${id}`, time: at(second), detection: { id, ruleId, time: at(second) } as DetectionEvent,
});
const comment = (id: string, second: number) => ({ kind: 'comment', id, time: at(second), comment: {} }) as unknown as TimelineEntry;
const shape = (entries: TimelineEntry[], gap?: number) =>
  foldTimeline(entries, gap).map((r) => (r.kind === 'detections' ? r.detections.map((d) => d.id).join('') : r.id));

describe('foldTimeline', () => {
  it('folds each rule on its own, at the place of its newest detection', () => {
    expect(shape([detection('a', 'ssh', 9), detection('b', 'web', 8), detection('c', 'ssh', 7), detection('e', 'ssh', 6)])).toEqual(['ace', 'b']);
  });

  it('never folds over what people did, nor over a long silence', () => {
    expect(shape([detection('a', 'ssh', 9), comment('c1', 8), detection('b', 'ssh', 7)])).toEqual(['a', 'c1', 'b']);
    expect(shape([detection('a', 'ssh', 50), detection('b', 'ssh', 30), detection('c', 'ssh', 5)], 20_000)).toEqual(['ab', 'c']);
  });
});

describe('spanText', () => {
  it.each([
    [0, 'in the same second'],
    [3, 'in 3 s'],
    [60, 'in 1 minute'],
    [7200, 'in 2 hours'],
  ])('%i seconds', (s, text) => expect(spanText(at(0), new Date(Date.parse(at(0)) + s * 1000))).toBe(text));
});

describe('incidentStory', () => {
  const base = { source: 'sigma', sourceRef: null, createdAt: at(0), resolvedAt: null, timeWindowStart: at(0), timeWindowEnd: at(3) } as const;
  const summary = (rules: Partial<IncidentDetectionSummary['rules'][number]>[], total: number) =>
    ({ total, rules, services: [{ name: 'sshd', count: 4 }, { name: 'nginx', count: 1 }], entities: [] }) as unknown as IncidentDetectionSummary;

  it('counts what fired, for how long and where', () => {
    expect(incidentStory(base, summary([{ title: 'SSH' }, { title: 'Web' }], 5))).toBe('2 rules fired 5 times in 3 s on sshd and nginx.');
    expect(incidentStory(base, summary([{ title: 'SSH' }], 1))).toBe('"SSH" fired once on sshd and nginx.');
    expect(incidentStory(base, summary([{ sourceKind: 'detector' }, { sourceKind: 'sigma' }], 2))).toContain('2 rules and detectors');
  });

  it('says what it can for the other sources', () => {
    const event = { id: 'e', kind: 'monitor_check' as const, time: at(1), summary: 'HTTP 503' };
    const monitor = { ...base, source: 'monitor' as const, sourceRef: { kind: 'monitor', id: 'm', name: 'Shop' } as never };
    expect(incidentStory({ ...monitor, resolvedAt: at(0 + 0) }, undefined, [event])).toBe(
      'The monitor "Shop" failed its checks. HTTP 503. It was over after 0 minutes.'
    );
    expect(incidentStory({ ...base, source: 'alert' })).toBe('An alert fired.');
    expect(incidentStory({ ...base, source: 'manual' })).toBe('Opened by hand.');
    expect(incidentStory({ ...base, source: 'external', sourceRef: { kind: 'external', id: 'x', name: 'Wazuh' } as never })).toBe('Reported by "Wazuh".');
  });
});

describe('isListOfRules', () => {
  const titles = ['SSH: wrong password', 'Web: command, run'];
  it('knows the text grouping writes from one somebody wrote', () => {
    expect(isListOfRules('Rules: Web: command, run, SSH: wrong password.', titles)).toBe(true);
    expect(isListOfRules('Rules: SSH: wrong password and 4 more.', titles)).toBe(true);
    expect(isListOfRules('Rules: SSH: wrong password. Ada is on it.', titles)).toBe(false);
    expect(isListOfRules('Seen before', titles)).toBe(false);
  });
});
