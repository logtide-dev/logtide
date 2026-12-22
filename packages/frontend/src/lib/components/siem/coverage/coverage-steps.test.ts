import { describe, it, expect } from 'vitest';
import type { CoverageResponse, CoverageRuleInfo, TechniqueCoverage } from '@logtide/shared';
import type { LogsourceTarget } from '$lib/api/sigma-tuning';
import { arrivingFolders, coverageSteps, fits, readyTechniques, type StepFacts } from './coverage-steps';

const technique = (id: string, over: Partial<TechniqueCoverage> = {}): TechniqueCoverage => ({
  id, name: `Name ${id}`, tactics: ['execution'], platforms: ['Linux'], state: 'not_covered', reasons: [],
  ruleIds: [], ruleCount: 0, detections: 0, externalDetections: 0, subtechniques: [], ...over,
});
const rule = (id: string, over: Partial<CoverageRuleInfo> = {}): CoverageRuleInfo => ({
  id, title: `Rule ${id}`, level: 'high', state: 'test', supported: true, readiness: 'can_match', missing: [],
  matchingProjects: 1, projects: 1, activeExceptions: 0, suppressed: 0, muted: false, ...over,
});
const coverage = (techniques: TechniqueCoverage[], rules: CoverageRuleInfo[] = []): CoverageResponse => ({
  techniques, rules, unknown: [], scope: { excludedPlatforms: [], includePreAttack: false },
  summary: { covered: 0, limited: 0, available: 0, notCovered: 0, total: techniques.length }, from: '', to: '',
});
const facts = (over: Partial<StepFacts> = {}): StepFacts => ({
  packs: [], logsources: new Map(), arriving: [], suggestions: [], sigmahq: [], ...over,
});
const pack = (over: object = {}) =>
  ({
    id: 'auth', name: 'Auth Pack', category: 'security', enabled: false,
    rules: [
      { id: 'a', name: 'A', logsource: { product: 'any' }, level: 'high', tags: ['attack.t1110', 'attack.t1110.001'] },
      { id: 'b', name: 'B', logsource: { product: 'linux', service: 'clamav' }, level: 'high', tags: ['attack.t1204'] },
    ],
    ...over,
  }) as unknown as StepFacts['packs'][number];

describe('what to do next', () => {
  it('moves only the tested rules that can match and reach something not covered yet', () => {
    const steps = coverageSteps(
      coverage(
        [
          technique('T1', { state: 'limited', ruleIds: ['ok', 'blind', 'muted', 'prod'] }),
          technique('T2', { state: 'covered', ruleIds: ['done'] }),
        ],
        [
          rule('ok'), rule('done'), rule('blind', { readiness: 'no_logs' }), rule('muted', { muted: true }),
          rule('prod', { state: 'production' }),
        ],
      ),
      facts(),
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({
      kind: 'promote', title: 'Move 1 rule from test to production', techniques: ['T1'], ruleIds: ['ok'],
    });
  });

  it('counts for a pack only the rules whose logs arrive, and each technique once', () => {
    const all = coverage([technique('T1110'), technique('T1204')]);
    expect(coverageSteps(all, facts({ packs: [pack()] }))[0]).toMatchObject({ kind: 'pack', techniques: ['T1110'] });
    const arriving = [{ product: 'linux', service: 'clamav' }];
    expect(coverageSteps(all, facts({ packs: [pack()], arriving }))[0].techniques).toEqual(['T1110', 'T1204']);
  });

  it('leaves out packs that are on, of another category, or that add nothing', () => {
    const all = coverage([technique('T1110', { state: 'covered' })]);
    expect(coverageSteps(all, facts({ packs: [pack()] }))).toEqual([]);
    const open = coverage([technique('T1110')]);
    expect(coverageSteps(open, facts({ packs: [pack({ enabled: true }), pack({ category: 'database' })] }))).toEqual([]);
  });

  it('offers rules that are off once, not also in the pack they belong to', () => {
    const all = coverage(
      [technique('T1110', { state: 'available', ruleIds: ['p'] }), technique('T1500', { state: 'available', ruleIds: ['own'] })],
      [rule('p', { state: 'off' }), rule('own', { state: 'off' })],
    );
    const steps = coverageSteps(all, facts({ packs: [pack()] }));
    expect(steps.map((s) => [s.kind, s.techniques])).toEqual([['turn_on', ['T1500']], ['pack', ['T1110']]]);
  });

  it('gives waiting rules to the service that may send their logs, and the rest to a new kind of log', () => {
    const all = coverage(
      [technique('T1', { state: 'limited', ruleIds: ['web'] }), technique('T2', { state: 'limited', ruleIds: ['audit', 'audit2'] })],
      [
        rule('web', { state: 'production', readiness: 'no_logs' }), rule('audit', { state: 'production', readiness: 'no_logs' }),
        rule('audit2', { readiness: 'no_logs' }),
      ],
    );
    const auditd = { product: 'linux', service: 'auditd' };
    const steps = coverageSteps(
      all,
      facts({
        logsources: new Map<string, LogsourceTarget>([['web', { category: 'webserver' }], ['audit', auditd], ['audit2', auditd]]),
        suggestions: [{ service: 'edge', kind: 'nginx', reason: 'service_name', targets: [{ category: 'webserver' }] }],
      }),
    );
    expect(steps.map((s) => [s.kind, s.title, s.techniques])).toEqual([
      ['source', 'Confirm what edge sends', ['T1']],
      ['send', 'Send a new kind of log: Linux: Linux audit (auditd)', ['T2']],
    ]);
    expect(steps[1].text).toContain('2 of your rules wait for it');
  });

  it('takes at most two SigmaHQ rules for a technique, the most serious first, and none where a rule exists', () => {
    const hq = (path: string, level: string, tag: string) => ({ path, title: path, level, tags: [tag] });
    const steps = coverageSteps(
      coverage([technique('T1190'), technique('T1110', { ruleCount: 1 })]),
      facts({
        sigmahq: [
          {
            folder: 'rules/web/webserver_generic',
            what: 'web servers',
            rules: [
              hq('low', 'low', 'attack.t1190'), hq('high', 'high', 'attack.t1190'), hq('crit', 'critical', 'attack.t1190'),
              hq('mine', 'high', 'attack.t1110'), hq('gone', 'high', 'attack.t9999'),
            ],
          },
        ],
      }),
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ kind: 'sigmahq', techniques: ['T1190'], title: 'Add 2 SigmaHQ rules for web servers' });
    expect(steps[0].kind === 'sigmahq' && steps[0].rules.map((r) => r.key)).toEqual(['crit', 'high']);
  });

  it('puts the greatest effect first, and knows what could be covered at once', () => {
    const steps = coverageSteps(
      coverage(
        [technique('T1110'), technique('T1204'), technique('T1', { state: 'limited', ruleIds: ['ok'] })],
        [rule('ok')],
      ),
      facts({ packs: [pack()], arriving: [{ product: 'linux', service: 'clamav' }] }),
    );
    expect(steps.map((s) => s.kind)).toEqual(['pack', 'promote']);
    expect([...readyTechniques(steps)].sort()).toEqual(['T1', 'T1110', 'T1204']);
  });
});

describe('kinds of logs', () => {
  it('a rule reads a source that says at least what the rule asks', () => {
    expect(fits({ category: 'webserver' }, { category: 'webserver', service: 'nginx' })).toBe(true);
    expect(fits({ product: 'linux', service: 'sshd' }, { product: 'linux' })).toBe(false);
    expect(fits({ product: 'any' }, {})).toBe(true);
  });

  it('looks in SigmaHQ only for logs that arrive', () => {
    expect(arrivingFolders([{ product: 'any' }])).toEqual([]);
    expect(arrivingFolders([{ product: 'linux', service: 'sshd' }]).map((f) => f.folder)).toEqual(['rules/linux/builtin/sshd']);
  });
});
