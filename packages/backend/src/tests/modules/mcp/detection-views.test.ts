import { describe, expect, it } from 'vitest';
import type { ComplianceControl, CoverageRuleInfo, TechniqueCoverage } from '@logtide/shared';
import type { DetectorView } from '../../../modules/siem/detectors/types.js';
import { coverageSteps, viewControl } from '../../../modules/mcp/views/coverage.js';
import { detectorInWords, scoreByRule, viewEstimate, viewException } from '../../../modules/mcp/views/detection.js';

const contribution = (ruleId: string, points: number, at: string) => ({
  detectionId: `${ruleId}-${at}`, ruleId, sourceKind: 'sigma' as const, ruleTitle: `Rule ${ruleId}`, service: 'api',
  severity: 'low' as const, at, repeat: 1, points, incidentId: null,
});

describe('views of the detection tools', () => {
  it('adds a score up by rule, most points first', () => {
    const rules = scoreByRule([
      contribution('a', 3, '2026-12-02T00:00:00.000Z'),
      contribution('b', 9, '2026-12-01T00:00:00.000Z'),
      contribution('a', 2, '2026-12-01T00:00:00.000Z'),
    ]);
    expect(rules).toMatchObject([
      { ruleId: 'b', times: 1, points: 9 },
      { ruleId: 'a', times: 2, points: 5, first: '2026-12-01T00:00:00.000Z', last: '2026-12-02T00:00:00.000Z' },
    ]);
  });

  it('describes only services of reachable projects', () => {
    const words = detectorInWords(
      {
        type: 'log_volume', channelIds: [], opensIncident: false,
        config: { services: [{ projectId: 'p1', service: 'web' }, { projectId: 'p2', service: 'payroll' }], timezone: 'UTC', sensitivity: 'low' },
      } as unknown as DetectorView,
      new Set(['p1']),
    );
    expect(words.watches).toBe('The number of logs and errors of 1 service: web');
  });

  it('shortens a long exception and tells an expired one', () => {
    const view = viewException({
      id: 'e', ruleId: 'r', sourceKind: 'sigma', reason: null, expiresAt: '2020-01-01T00:00:00.000Z', hitCount: 3, lastHitAt: null,
      createdBy: null, createdAt: '2019-01-01T00:00:00.000Z',
      conditions: [{ field: 'service', operator: 'in', values: Array.from({ length: 50 }, (_, i) => `s${i}`) }],
    });
    expect(view).toMatchObject({ active: false, heldBack: 3, conditions: [{ moreValues: 30 }] });
    expect(view.conditions[0].values).toHaveLength(20);
  });

  it('keeps a page of the longest exceptions small', () => {
    const long = 'x'.repeat(500);
    const view = viewException(
      {
        id: 'e', ruleId: 'r', sourceKind: 'sigma', reason: long, expiresAt: null, hitCount: 0, lastHitAt: null, createdBy: null,
        createdAt: '2019-01-01T00:00:00.000Z',
        conditions: Array.from({ length: 5 }, () => ({ field: 'f', operator: 'in' as const, values: Array.from({ length: 50 }, () => long) })),
      },
      { listed: true },
    );
    expect(JSON.stringify(view).length).toBeLessThan(6_000);
    expect(view.conditions[0]).toMatchObject({ moreValues: 45 });
  });

  it('says when an estimate looked at a part only', () => {
    const cut = viewEstimate({ scanned: 5000, excluded: 7, unknown: 0, truncated: true, days: 30 });
    expect(cut).toMatchObject({ detections: 7, outOf: 5000, partial: true, note: expect.stringContaining('only the newest 5,000') });
    expect(viewEstimate({ scanned: 2, excluded: 1, unknown: 0, truncated: false, days: 30 })).not.toHaveProperty('note');
  });

  it('keeps the next steps small and leaves covered techniques out', () => {
    const rules = Array.from({ length: 40 }, (_, i) => ({
      id: `r${i}`, title: `Rule ${i}`, level: 'high', state: 'test', supported: true, readiness: 'can_match', missing: [],
      matchingProjects: 1, projects: 1, activeExceptions: 0, suppressed: 0, muted: false,
    })) as CoverageRuleInfo[];
    const technique = (id: string, state: string, ruleIds: string[]) =>
      ({ id, name: id, tactics: [], platforms: [], state, reasons: [], ruleIds, ruleCount: ruleIds.length, detections: 0, externalDetections: 0, subtechniques: [] }) as TechniqueCoverage;
    const steps = coverageSteps(
      [technique('T1', 'limited', rules.slice(0, 30).map((r) => r.id)), technique('T2', 'covered', ['r35']), technique('T3', 'not_covered', [])],
      rules,
    );
    expect(steps.readyInTest).toMatchObject({ rulesTotal: 30, techniquesTotal: 1 });
    expect(steps.readyInTest.rules).toHaveLength(10);
    expect(steps.techniquesWithoutAnyRule).toBe(1);
  });

  it('says what an article lacks', () => {
    const control = (rules: Partial<ComplianceControl['rules'][number]>[]) =>
      ({ id: 'x', description: 'd', rules, detections: 0, incidentsOpen: 0, incidentsClosed: 0, incidentsFalsePositive: 0, meanSecondsToClose: 5400 }) as ComplianceControl;
    expect(viewControl(control([])).missing).toEqual(['No rule is confirmed for it.']);
    expect(viewControl(control([{ status: 'confirmed', state: 'test' }, { status: 'proposed', state: 'off' }])).missing).toEqual([
      'None of its confirmed rules is in production.',
      'Proposed rules an owner or admin has not looked at yet: 1.',
    ]);
    expect(viewControl(control([{ status: 'confirmed', state: 'production' }]))).toMatchObject({ missing: [], found: { meanHoursToClose: 1.5 } });
  });
});
