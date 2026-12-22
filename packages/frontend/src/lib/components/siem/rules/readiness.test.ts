import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { cannotRun, readinessView } from './readiness';
import ReadinessBadge from './ReadinessBadge.svelte';
import { describeLogsource } from '../shared/plain-logsource';

const summary = (state: 'can_match' | 'missing_fields' | 'unknown' | 'no_logs', missing: string[] = []) => ({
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

describe('readinessView', () => {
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

describe('ReadinessBadge', () => {
  it('opens the details from a button named after the rule', async () => {
    render(ReadinessBadge, {
      rule: { ...rule, title: 'Scanner', readiness: summary('missing_fields', ['c-ip']) },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Missing fields: details for Scanner' }));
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
