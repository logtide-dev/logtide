import { describe, it, expect } from 'vitest';
import type { ComplianceControl, ComplianceReport, ComplianceRule, SigmaRuleListItem } from '@logtide/shared';
import { anchorOf, evidenceState, gapsOf, obstacleOf, ruleState, summaryText, type Obstacle } from './report-model';
import { STANDARDS, controlWords, isStandard, rememberStandard, rememberedStandard } from './standards';
// The controls as the server has them: every one needs its words here.
import { CONTROLS } from '../../../../../../backend/src/modules/compliance/mapping';

const rule = (ruleId: string, over: Partial<ComplianceRule> = {}): ComplianceRule => ({
  ruleId,
  title: `Rule ${ruleId}`,
  state: 'production',
  status: 'confirmed',
  origin: 'pack',
  ...over,
});
const control = (over: Partial<ComplianceControl> = {}): ComplianceControl => ({
  id: 'Art. 21(2)(b)',
  description: 'Notice security incidents and handle them',
  rules: [rule('a')],
  detections: 5,
  incidentsOpen: 0,
  incidentsClosed: 1,
  incidentsFalsePositive: 0,
  meanSecondsToClose: 60,
  ...over,
});
const NONE = new Map<string, Obstacle>();
const kinds = (c: ComplianceControl, obstacles: ReadonlyMap<string, Obstacle> | null = NONE) => gapsOf(c, obstacles).map((g) => g.kind);

describe('evidence of an article', () => {
  it('has evidence when a running rule found something and nothing is missing', () => {
    expect(gapsOf(control(), NONE)).toEqual([]);
    expect(evidenceState(control(), NONE).label).toBe('Has evidence');
  });

  it('is partial as soon as something is missing', () => {
    expect(evidenceState(control({ incidentsOpen: 2 }), NONE).label).toBe('Partly');
    expect(evidenceState(control({ rules: [rule('a'), rule('b', { state: 'test' })] }), NONE).label).toBe('Partly');
    expect(evidenceState(control({ detections: 0, incidentsClosed: 0 }), NONE).label).toBe('Partly');
  });

  it('has none without a rule, or with rules that cannot find anything', () => {
    const empty = { detections: 0, incidentsClosed: 0 };
    expect(evidenceState(control({ ...empty, rules: [] }), NONE).label).toBe('No evidence yet');
    expect(evidenceState(control({ ...empty, rules: [rule('a', { state: 'off' })] }), NONE).label).toBe('No evidence yet');
    expect(evidenceState(control(empty), new Map([['a', 'no_logs' as const]])).label).toBe('No evidence yet');
  });

  it('does not count a suggested rule', () => {
    const c = control({ rules: [rule('a', { status: 'proposed' })], detections: 0, incidentsClosed: 0 });
    expect(kinds(c)).toEqual(['no_rule']);
    expect(gapsOf(c, NONE)[0].text).toBe('No rule is confirmed for this. 1 suggested rule waits for an owner or admin to confirm.');
    expect(evidenceState(c, NONE).label).toBe('No evidence yet');
  });

  it('never claims compliance', () => {
    for (const c of [control(), control({ incidentsOpen: 1 }), control({ rules: [] })]) {
      expect(evidenceState(c, NONE).label).not.toMatch(/compl|met|pass|cover/i);
    }
  });
});

describe('what is missing', () => {
  const mixed = control({
    rules: [rule('a'), rule('b', { state: 'test' }), rule('c', { state: 'off' }), rule('d', { state: 'draft' }), rule('e'), rule('f')],
    incidentsOpen: 3,
  });
  const obstacles = new Map<string, Obstacle>([['e', 'missing_fields'], ['f', 'no_logs'], ['c', 'no_logs']]);

  it('names each problem once, with its rules', () => {
    const gaps = gapsOf(mixed, obstacles);
    expect(gaps.map((g) => [g.kind, g.rules.map((r) => r.ruleId)])).toEqual([
      ['off', ['c', 'd']],
      ['test', ['b']],
      ['missing_fields', ['e']],
      ['no_logs', ['f']],
      ['open_incidents', []],
    ]);
    expect(gaps.map((g) => g.text)).toContain('2 rules are off or drafts, so they find nothing.');
    expect(gaps.map((g) => g.text)).toContain('3 incidents are still open.');
  });

  it('leads where each one is solved', () => {
    expect(Object.fromEntries(gapsOf(mixed, obstacles).map((g) => [g.kind, g.link?.href]))).toEqual({
      off: '/dashboard/security/rules?state=off,draft',
      test: '/dashboard/security/rules?state=test',
      missing_fields: '/dashboard/security/log-sources?tab=fields',
      no_logs: '/dashboard/security/log-sources',
      open_incidents: '/dashboard/incidents?source=sigma&project=all',
    });
    expect(gapsOf(control({ incidentsOpen: 1 }), NONE, 'p1')[0].link?.href).toBe('/dashboard/incidents?source=sigma&project=p1&ruleId=a');
  });

  it('says nothing about matching when it could not be checked', () => {
    expect(kinds(mixed, null)).toEqual(['off', 'test', 'open_incidents']);
  });
});

describe('rules', () => {
  it('have the words of the list of rules', () => {
    const stuck = new Map<string, Obstacle>([['a', 'missing_fields']]);
    expect(ruleState(rule('a'), NONE).label).toBe('Running');
    expect(ruleState(rule('a'), stuck).label).toBe('Cannot match: missing fields');
    expect(ruleState(rule('a', { state: 'test' }), stuck).label).toBe('In test, cannot match: missing fields');
    expect(ruleState(rule('a', { state: 'off' }), stuck).label).toBe('Off');
  });

  it('that fired lately can match, whatever the last check said', () => {
    const item = { supported: true, readiness: { state: 'no_logs' }, hits7d: 0, testHits7d: 0, lastFiredAt: null } as unknown as SigmaRuleListItem;
    expect(obstacleOf(item)).toBe('no_logs');
    expect(obstacleOf({ ...item, hits7d: 3 })).toBeNull();
    expect(obstacleOf({ ...item, supported: false, hits7d: 3 })).toBe('not_supported');
  });
});

describe('the sentence of the report', () => {
  const report = (controls: ComplianceControl[]) =>
    ({ controls, from: '2026-11-22T00:00:00.000Z', to: '2026-12-22T00:00:00.000Z' }) as ComplianceReport;

  it('has the exact totals when one article has every rule', () => {
    const all = control({ rules: [rule('a'), rule('b')], detections: 126, incidentsOpen: 22, incidentsClosed: 0 });
    expect(summaryText(report([all, control({ rules: [rule('b')], detections: 100 })]), ['article', 'articles'])).toBe(
      '2 articles, 2 rules help with them, 126 detections and 22 incidents in 30 days.'
    );
  });

  it('never adds up articles that share detections', () => {
    const text = summaryText(report([control({ detections: 9 }), control({ rules: [rule('b')], detections: 4 })]), ['article', 'articles']);
    expect(text).toBe('2 articles, 2 rules help with them, at least 9 detections and 1 incident in 30 days.');
  });

  it('says so when no rule is confirmed', () => {
    expect(summaryText(report([control({ rules: [] })]), ['article', 'articles'])).toBe('1 article, no confirmed rule helps with them yet.');
  });
});

describe('standards', () => {
  it('have plain words for every control of the server', () => {
    for (const [framework, controls] of Object.entries(CONTROLS)) {
      if (!isStandard(framework)) throw new Error(framework);
      expect(STANDARDS[framework].about).not.toBe('');
      for (const c of controls) expect(controlWords(framework, c.id).asks, `${framework} ${c.id}`).not.toBe('');
    }
    expect(controlWords('nis2', 'Art. 99').helps).toMatch(/read your logs/);
  });

  it('remember the last choice and ignore anything else', () => {
    localStorage.clear();
    expect(rememberedStandard()).toBeNull();
    rememberStandard('gdpr');
    expect(rememberedStandard()).toBe('gdpr');
    localStorage.setItem('logtide:compliance-standard', 'nope');
    expect(rememberedStandard()).toBeNull();
  });

  it('give each article an address that is valid', () => {
    expect(anchorOf('Art. 21(2)(b)')).toBe('control-Art-21-2-b-');
  });
});
