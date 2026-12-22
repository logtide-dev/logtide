import { describe, it, expect } from 'vitest';
import type { TechniqueCoverage } from '@logtide/shared';
import { cellLabel, exceptionText, filterTechniques, listRows, matchText, tacticColumns } from './coverage-model';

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

  it('keeps only what an external source saw, parents of it included', () => {
    const seen = [technique('T1059', { subtechniques: [technique('T1059.001', { externalDetections: 2 })] }), all[1]];
    const filter = { state: '' as const, platform: '', text: '', external: true };
    expect(listRows(seen, filter).map((t) => t.id)).toEqual(['T1059', 'T1059.001']);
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

  const rule = {
    id: 'r',
    title: 'R',
    level: 'high',
    state: 'production' as const,
    supported: true,
    missing: ['user'],
    readiness: null,
    matchingProjects: 0,
    projects: 1,
    activeExceptions: 0,
    suppressed: 0,
    muted: false,
  };

  it('lists sub-techniques under their technique, filtered like it', () => {
    const rows = (filter: Parameters<typeof filterTechniques>[1]) => listRows(all, filter).map((t) => t.id);
    expect(rows({ state: '', platform: '', text: '' })).toEqual(['T1059', 'T1059.001', 'T1190', 'T1078']);
    expect(rows({ state: 'covered', platform: '', text: '' })).toEqual(['T1059', 'T1059.001', 'T1190']);
    expect(rows({ state: 'limited', platform: '', text: '' })).toEqual(['T1059']);
  });

  it('says when only some projects match, and what exceptions hide', () => {
    expect(matchText({ ...rule, readiness: 'can_match', matchingProjects: 1, projects: 3 })).toBe(
      'Can match in 1 of 3 projects'
    );
    expect(matchText({ ...rule, readiness: 'can_match', matchingProjects: 1 })).toBe('Can match');
    expect(exceptionText(rule)).toBe('');
    expect(exceptionText({ ...rule, activeExceptions: 1, suppressed: 1 })).toBe('1 active exception, 1 match suppressed');
    expect(exceptionText({ ...rule, activeExceptions: 2, suppressed: 1500, muted: true })).toBe(
      '2 active exceptions, 1,500 matches suppressed, one of them catches everything'
    );
  });

  it('says why a rule cannot match', () => {
    expect(matchText({ ...rule, readiness: 'missing_fields' })).toBe('Missing fields: user');
    expect(matchText({ ...rule, readiness: null })).toBe('Not checked yet');
    expect(matchText({ ...rule, supported: false, readiness: 'can_match' })).toBe('Not supported');
  });
});
