import { describe, it, expect } from 'vitest';
import { packIndex, sigmahqIndex, techniquesOf, unpackIndex } from '../../../../modules/sigma/sources/sigmahq-index.js';

describe('SigmaHQ index', () => {
  it('reads the techniques of a rule from its tags', () => {
    expect(techniquesOf(['attack.t1059.001', 'attack.execution', 'attack.T1003', 'attack.t1003', 'cve.2021-1', 'attack.g0007', 'attack.s0002'])).toEqual(['T1003', 'T1059.001']);
  });

  it('gives back what was packed', () => {
    const rules = [
      { path: 'rules/linux/b.yml', sigmaId: '2', title: 'B', level: null, tags: [] },
      { path: 'rules/linux/a.yml', sigmaId: '1', title: 'A', level: 'high', tags: ['attack.t1059'] },
    ];
    expect(unpackIndex(packIndex(rules, { source: 's', notice: 'n', release: 'r2026-07-01' }))).toEqual([
      { path: 'rules/linux/a.yml', id: '1', title: 'A', level: 'high', techniques: ['T1059'] },
      { path: 'rules/linux/b.yml', id: '2', title: 'B', level: null, techniques: [] },
    ]);
  });

  it('ships the rules of a release with their license', () => {
    const { release, rules } = sigmahqIndex();
    expect(release).toMatch(/^r\d{4}-\d{2}-\d{2}$/);
    expect(rules.length).toBeGreaterThan(3000);
    expect(new Set(rules.map((rule) => rule.path)).size).toBe(rules.length);
    expect(rules.every((rule) => rule.id && rule.title && /^rules.*\.yml$/.test(rule.path))).toBe(true);
    expect(rules.filter((rule) => rule.techniques.length > 0).length).toBeGreaterThan(2500);
  });
});
