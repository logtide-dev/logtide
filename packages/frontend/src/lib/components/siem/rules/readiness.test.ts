import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { SIGMA_READINESS_STATES, type SigmaReadinessState } from '@logtide/shared';
import { cannotRun, READINESS_STATES, readinessView } from './readiness';
import { matchText } from '../coverage/coverage-model';
import RuleStatus from './RuleStatus.svelte';
import { describeLogsource } from '../shared/plain-logsource';

const summary = (state: SigmaReadinessState, missing: string[] = []) => ({
  state,
  missing,
  projects: 1,
  totalProjects: 2,
  checkedAt: '2026-12-20T10:00:00.000Z',
});

const rule = { supported: true, supportProblems: [], logsource: { category: 'webserver' }, readiness: null };

describe('describeLogsource', () => {
  it('says what a Sigma log source is', () => {
    expect(describeLogsource({ category: 'webserver' })).toBe('Web server logs');
    expect(describeLogsource({ product: 'linux', service: 'sshd' })).toBe('Linux: SSH server (sshd)');
    expect(describeLogsource({ product: 'zeek' })).toBe('Zeek logs');
    expect(describeLogsource({})).toBe('Any logs');
  });
});

describe('every readiness there is', () => {
  it.each(SIGMA_READINESS_STATES)('%s has a filter, a name, an explanation on the rule and a text in the coverage', async (state) => {
    const checked = { ...rule, readiness: summary(state) };
    const none = readinessView(rule);
    const view = readinessView(checked);
    expect(view.key).toBe(state);
    expect(view.label).toBeTruthy();
    expect(view.label).not.toBe(none.label);
    expect(view.what).not.toBe(none.what);
    expect(READINESS_STATES.find((s) => s.value === state)?.label).toBe(view.label);

    render(RuleStatus, { rule: { ...checked, title: 'R', state: 'production', evaluationErrors: 0, quietUntil: null } as never });
    await fireEvent.click(screen.getByRole('button', { name: /: details for R$/ }));
    expect(await screen.findByText(`Can it match your logs: ${view.label}`)).toBeInTheDocument();

    const inCoverage = { supported: true, readiness: state, missing: [], matchingProjects: 1, projects: 1 } as never;
    expect(matchText(inCoverage)).not.toBe(matchText({ supported: true, readiness: null } as never));
  });

  it('has a name of its own for each', () => {
    expect(new Set(READINESS_STATES.map((s) => s.label)).size).toBe(SIGMA_READINESS_STATES.length);
  });
});

describe('readinessView', () => {
  it('does not call a rule that fired lately unable to match, and says what the check saw', () => {
    const view = readinessView({ ...rule, readiness: summary('no_logs'), hits7d: 6 });
    expect(view.label).toBe('Yes, it fired lately');
    expect(view.what).toContain('saw no logs of the kind it reads');
    expect(view.fix).toBe('');
  });

  it('names the missing fields and how to add them', () => {
    const view = readinessView({ ...rule, readiness: summary('missing_fields', ['cs-user-agent']) });
    expect(view.label).toBe('Missing fields');
    expect(view.missing).toEqual(['cs-user-agent']);
    expect(view.link?.href).toBe('/dashboard/security/log-sources?tab=fields');
  });

  it('says which logs are wanted when none match', () => {
    const view = readinessView({ ...rule, readiness: summary('no_logs') });
    expect(view.what).toContain('Web server logs');
    expect(view.link?.href).toBe('/dashboard/security/log-sources');
  });

  it('puts not supported before any stored state and gives the reasons', () => {
    const view = readinessView({
      ...rule,
      supported: false,
      supportProblems: [{ code: 'x', message: 'count() is not supported', path: 'condition' }],
      readiness: summary('can_match'),
    });
    expect(view.label).toBe('Not supported');
    expect(view.problems).toEqual(['count() is not supported']);
  });

  it('does not call a rule hopeless when a service could not be read', () => {
    const view = readinessView({ ...rule, readiness: summary('unknown') });
    expect(view.label).toBe('Not known yet');
    expect(view.what).toContain('tries again by itself');
    expect(view.link).toBeUndefined();
  });

  it('says so when nothing was computed yet', () => {
    expect(readinessView(rule).label).toBe('Not checked yet');
  });
});

describe('RuleStatus', () => {
  it('opens the details from a button named after the rule', async () => {
    render(RuleStatus, {
      rule: {
        ...rule, title: 'Scanner', state: 'test', evaluationErrors: 0, quietUntil: null, readiness: summary('missing_fields', ['c-ip']),
      } as never,
    });
    await fireEvent.click(screen.getByRole('button', { name: 'In test, cannot match: missing fields: details for Scanner' }));
    expect(await screen.findByText('c-ip')).toBeInTheDocument();
    expect(screen.getByText('How to fix it:')).toBeInTheDocument();
    expect(screen.getByText(/In 1 of 2 projects/)).toBeInTheDocument();
  });
});

describe('a rule that ignores its count', () => {
  it('keeps running, so it is not shown as not supported', () => {
    const counted = { ...rule, supported: false, ignoresCount: true, readiness: summary('can_match') };
    expect(cannotRun(counted)).toBe(false);
    expect(readinessView(counted).label).toBe('Can match');
  });
});
