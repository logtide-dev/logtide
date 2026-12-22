import { describe, it, expect } from 'vitest';
import { ruleStatus } from './rule-status';

type Rule = Parameters<typeof ruleStatus>[0];
const readiness = (state: string) => ({ state, missing: [], projects: 1, totalProjects: 1, checkedAt: '2026-12-22T00:00:00.000Z' });
const rule = (over: Record<string, unknown> = {}) =>
  ({ state: 'production', supported: true, evaluationErrors: 0, quietUntil: null, readiness: readiness('can_match'), ...over }) as unknown as Rule;

describe('ruleStatus', () => {
  it.each([
    ['Running', {}],
    ['Running', { readiness: readiness('unknown') }],
    ['In test', { state: 'test' }],
    ['Draft', { state: 'draft' }],
    ['Off', { state: 'off' }],
    ['Cannot match: missing fields', { readiness: readiness('missing_fields') }],
    ['Cannot match: no such logs', { readiness: readiness('no_logs') }],
    ['In test, cannot match: no such logs', { state: 'test', readiness: readiness('no_logs') }],
    ['In test, cannot match: missing fields', { state: 'test', readiness: readiness('missing_fields') }],
    ['Running', { readiness: readiness('no_logs'), hits7d: 6 }],
    ['Running', { readiness: readiness('missing_fields'), lastFiredAt: new Date().toISOString() }],
    ['Cannot match: no such logs', { readiness: readiness('no_logs'), lastFiredAt: '2020-01-01T00:00:00.000Z' }],
    ['In test', { state: 'test', readiness: readiness('no_logs'), testHits7d: 1 }],
    ['Cannot run: not supported', { state: 'off', supported: false }],
    ['Running, some logs not checked', { evaluationErrors: 3 }],
    ['In test, some logs not checked', { state: 'test', evaluationErrors: 3 }],
    ['Running, fires on every match', { supported: false, ignoresCount: true }],
  ])('%s', (label, over) => {
    expect(ruleStatus(rule(over)).label).toBe(label);
  });

  it('does not warn about the logs of a rule that is off', () => {
    expect(ruleStatus(rule({ state: 'off', readiness: readiness('no_logs') }))).toEqual({ label: 'Off', tone: 'idle' });
  });

  it('says until when a rule is quiet, and stops saying it after', () => {
    const quiet = rule({ quietUntil: '2026-12-22T10:00:00.000Z' });
    expect(ruleStatus(quiet, Date.parse('2026-12-22T09:00:00.000Z')).label).toMatch(/^Quiet until/);
    expect(ruleStatus(quiet, Date.parse('2026-12-22T11:00:00.000Z')).label).toBe('Running');
  });
});
