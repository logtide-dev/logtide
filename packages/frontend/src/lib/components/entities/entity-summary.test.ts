import { describe, it, expect } from 'vitest';
import type { EntityDetail } from '$lib/api/risk';
import { firedText, groupByRule, incidentsOf, nextStep, scoreText } from './entity-summary';

type C = EntityDetail['contributions'][number];
const c = (id: string, over: Partial<C> = {}): C => ({
  detectionId: id,
  ruleId: 'web',
  sourceKind: 'sigma',
  ruleTitle: 'Web shell',
  service: 'nginx',
  severity: 'critical',
  at: '2026-12-22T12:00:00Z',
  repeat: 1,
  points: 10,
  incidentId: null,
  ...over,
});
const now = new Date('2026-12-23T12:00:00Z');

describe('scoreText', () => {
  it('compares the score with the line in words', () => {
    expect(scoreText(464, 100)).toBe('464 points, more than four times the 100 that open an incident.');
    expect(scoreText(200, 100)).toBe('200 points, twice the 100 that open an incident.');
    expect(scoreText(130, 100)).toBe('130 points, over the 100 that open an incident.');
    expect(scoreText(100, 100)).toBe('100 points, exactly the 100 that open an incident.');
    expect(scoreText(30, 100)).toBe('30 points, 70 below the 100 that open an incident.');
    expect(scoreText(1200, 100)).toBe('1,200 points, 12 times the 100 that open an incident.');
  });
});

describe('groupByRule', () => {
  const rows = [
    c('a', { points: 50 }),
    c('s', { ruleId: 'ssh', ruleTitle: 'SSH', service: 'sshd', severity: 'medium', points: 15, at: '2026-12-22T10:00:00Z' }),
    c('b', { points: 25, at: '2026-12-22T14:00:00Z' }),
  ];

  it('makes one row per rule, whose points add up to those of the detections', () => {
    const groups = groupByRule(rows);
    expect(groups.map((g) => [g.title, g.count, g.points])).toEqual([['Web shell', 2, 75], ['SSH', 1, 15]]);
    expect(groups[0]).toMatchObject({ first: '2026-12-22T12:00:00Z', last: '2026-12-22T14:00:00Z' });
    expect(groups[0].detections.map((d) => d.detectionId)).toEqual(['b', 'a']);
  });

  it('keeps a rule and a detector with the same id apart, and shows the worst severity', () => {
    const groups = groupByRule([c('a', { severity: 'low' }), c('b', { severity: 'high' }), c('d', { sourceKind: 'detector' })]);
    expect(groups).toHaveLength(2);
    expect(groups.find((g) => g.sourceKind === 'sigma')!.severity).toBe('high');
  });

  it('says what fired, how often, where and since when', () => {
    expect(firedText(groupByRule(rows), 0, now)).toBe('Two rules fired 3 times on nginx and sshd since yesterday.');
    expect(firedText(groupByRule([rows[0]]), 0, new Date('2026-12-22T13:00:00Z'))).toBe('One rule fired once on nginx today.');
    expect(firedText([], 0, now)).toBe('Nothing counts at the moment.');
  });

  it('claims only what was loaded', () => {
    expect(firedText(groupByRule(rows), 7, now)).toBe('At least two rules fired 10 times, mainly on nginx and sshd.');
  });
});

describe('incidentsOf', () => {
  const incident = (id: string, status = 'open') => ({ id, title: id, status }) as EntityDetail['incidents'][number];
  const entity = (incidents: EntityDetail['incidents'], contributions: C[] = [], otherContributions = 0) => ({ incidents, contributions, otherContributions });

  it('sets the closed ones apart and dates them by their last detection', () => {
    const found = incidentsOf(
      entity([incident('1'), incident('2', 'resolved'), incident('3', 'false_positive'), incident('4', 'investigating')], [
        c('a', { incidentId: '1' }),
        c('b', { incidentId: '1', at: '2026-12-22T15:00:00Z' }),
      ]),
    );
    expect(found.open.map((i) => i.id)).toEqual(['1', '4']);
    expect(found.closed.map((i) => i.id)).toEqual(['2', '3']);
    expect(found.open[0]).toMatchObject({ last: '2026-12-22T15:00:00Z', detections: 2 });
    expect(found.open[1].last).toBeNull();
  });

  it('does not say all when the server may have cut the list', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => incident(String(i)));
    const touched = Array.from({ length: 21 }, (_, i) => c(`d${i}`, { incidentId: String(i) }));
    expect(incidentsOf(entity(twenty)).cut).toBe(false);
    expect(incidentsOf(entity(twenty, touched)).cut).toBe(true);
    expect(incidentsOf(entity(twenty, [], 5)).cut).toBe(true);
  });
});

describe('nextStep', () => {
  const base = { score: 30, threshold: 100, excluded: false, partial: false };
  it('says what to do', () => {
    expect(nextStep(base, 0)).toMatch(/nothing to do for now/);
    expect(nextStep(base, 1)).toMatch(/Start from its open incident/);
    expect(nextStep(base, 4)).toMatch(/Start from its open incidents/);
    expect(nextStep({ ...base, score: 120 }, 0)).toMatch(/No incident is open/);
    expect(nextStep({ ...base, partial: true }, 0)).not.toMatch(/nothing to do/);
    expect(nextStep({ ...base, excluded: true }, 0)).toMatch(/excluded/);
  });
});
