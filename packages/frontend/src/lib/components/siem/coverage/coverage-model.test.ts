import { describe, it, expect } from 'vitest';
import type { TechniqueCoverage } from '@logtide/shared';
import { cellLabel, filterTechniques, matchText, tacticColumns } from './coverage-model';

function technique(id: string, over: Partial<TechniqueCoverage> = {}): TechniqueCoverage {
  return {
    id,
    name: `Name ${id}`,
    tactics: ['execution'],
    platforms: ['Linux'],
    state: 'not_covered',
    reasons: [],
    ruleIds: [],
    ruleCount: 0,
    detections: 0,
    externalDetections: 0,
    subtechniques: [],
    ...over,
  };
}

const all = [
  technique('T1059', {
    state: 'limited',
    subtechniques: [technique('T1059.001', { state: 'covered', platforms: ['Windows'] })],
  }),
  technique('T1190', { state: 'covered', tactics: ['initial-access'] }),
  technique('T1078', { tactics: ['initial-access', 'persistence'] }),
];

describe('coverage model', () => {
  it('filters by state, platform and text, keeping parents of what matches', () => {
    const ids = (filter: Parameters<typeof filterTechniques>[1]) => filterTechniques(all, filter).map((t) => t.id);
    expect(ids({ state: 'covered', platform: '', text: '' })).toEqual(['T1059', 'T1190']);
    expect(ids({ state: '', platform: 'Windows', text: '' })).toEqual(['T1059']);
    expect(ids({ state: '', platform: '', text: 't1078' })).toEqual(['T1078']);
  });

  it('puts a technique in every tactic it has, in matrix order, counting before the filter', () => {
    const columns = tacticColumns(all, [all[1]]);
    expect(columns.map((c) => c.key)).toEqual(['initial-access', 'execution', 'persistence']);
    expect(columns[0]).toMatchObject({ covered: 1, total: 2 });
    expect(columns[0].techniques.map((t) => t.id)).toEqual(['T1190']);
    expect(columns[1].techniques).toEqual([]);
  });

  it('names a cell with its state and counts', () => {
    expect(cellLabel(technique('T1190', { state: 'covered', ruleCount: 1, detections: 1200 }))).toBe(
      'T1190 Name T1190: covered, 1 rule, 1,200 detections'
    );
  });

  it('says why a rule cannot match', () => {
    const rule = { id: 'r', title: 'R', level: 'high', state: 'production' as const, supported: true, missing: ['user'] };
    expect(matchText({ ...rule, readiness: 'missing_fields' })).toBe('Missing fields: user');
    expect(matchText({ ...rule, readiness: null })).toBe('Not checked yet');
    expect(matchText({ ...rule, supported: false, readiness: 'can_match' })).toBe('Not supported');
  });
});
