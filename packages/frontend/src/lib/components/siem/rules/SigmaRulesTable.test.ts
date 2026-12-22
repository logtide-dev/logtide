import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import type { SigmaRuleListItem } from '@logtide/shared';
import SigmaRulesTable from './SigmaRulesTable.svelte';

function rule(over: Partial<SigmaRuleListItem> = {}): SigmaRuleListItem {
  return {
    id: 'r1',
    organizationId: 'org-1',
    projectId: null,
    sigmaId: 'abc',
    title: 'Suspicious login',
    description: 'Detects many failed logins',
    author: null,
    date: null,
    level: 'high',
    status: 'stable',
    logsource: {},
    detection: {},
    emailRecipients: null,
    webhookUrl: null,
    alertRuleId: null,
    conversionStatus: 'success',
    conversionNotes: null,
    enabled: true,
    state: 'production',
    stateChangedAt: null,
    tags: null,
    mitreTactics: ['initial_access', 'execution', 'impact'],
    mitreTechniques: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    source: 'custom',
    packId: null,
    hits7d: 1234,
    testHits7d: 0,
    lastFiredAt: '2026-10-20T10:00:00.000Z',
    exceptionCount: 0,
    evaluationErrors: 0,
    lastEvaluationError: null,
    lastEvaluationErrorAt: null,
    supported: true,
    supportProblems: [],
    ignoresCount: false,
    quietUntil: null,
    ...over,
  };
}

const base = { loading: false, movingId: null, onState: vi.fn() };
const stateField = (name = 'State of Suspicious login') => screen.getAllByRole('combobox', { name })[0];

describe('SigmaRulesTable', () => {
  it('for a member the state cannot be changed and rows cannot be selected', () => {
    render(SigmaRulesTable, { ...base, canManage: false, rules: [rule()] });
    expect(stateField()).toBeDisabled();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  });

  it('for an admin the state can be changed and rows can be selected', () => {
    render(SigmaRulesTable, { ...base, rules: [rule()] });
    expect(stateField()).not.toBeDisabled();
    expect(screen.queryAllByRole('checkbox').length).toBeGreaterThan(0);
  });

  it('renders one row per rule with hits formatted en-US', () => {
    render(SigmaRulesTable, {
      ...base,
      rules: [rule(), rule({ id: 'r2', title: 'Port scan', hits7d: 0 })],
    });
    expect(screen.getByRole('link', { name: 'Suspicious login' })).toHaveAttribute(
      'href',
      '/dashboard/security/rules/r1',
    );
    expect(screen.getByRole('link', { name: 'Port scan' })).toBeInTheDocument();
    expect(screen.getByText('1,234')).toBeInTheDocument();
    // header row + 2 data rows
    expect(screen.getAllByRole('row')).toHaveLength(3);
  });

  it('shows Never when lastFiredAt is null', () => {
    render(SigmaRulesTable, { ...base, rules: [rule({ lastFiredAt: null })] });
    expect(screen.getByText('Never')).toBeInTheDocument();
  });

  it('shows two tactics and a +N chip', () => {
    render(SigmaRulesTable, { ...base, rules: [rule()] });
    expect(screen.getByText('Initial Access')).toBeInTheDocument();
    expect(screen.getByText('Execution')).toBeInTheDocument();
    expect(screen.queryByText('Impact')).toBeNull();
    expect(screen.getByText('+1')).toBeInTheDocument();
  });

  it('labels the source column', () => {
    render(SigmaRulesTable, {
      ...base,
      rules: [
        rule({ id: 'a', title: 'A', source: 'sigmahq' }),
        rule({ id: 'b', title: 'B', source: 'pack', packId: 'startup-reliability' }),
      ],
      packNames: {},
    });
    expect(screen.getByText('SigmaHQ')).toBeInTheDocument();
    expect(screen.getByText('Startup reliability')).toBeInTheDocument();
  });

  it('shows the state of each rule and what it found in test', () => {
    render(SigmaRulesTable, { ...base, rules: [rule({ state: 'test', enabled: false, testHits7d: 12 })] });
    expect(stateField()).toHaveTextContent('Test');
    expect(screen.getAllByText('12 in test').length).toBeGreaterThan(0);
  });

  it('state and actions button have aria-labels containing the rule title', () => {
    render(SigmaRulesTable, { ...base, rules: [rule()] });
    expect(stateField()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Actions for Suspicious login' })).toBeInTheDocument();
  });

  it('select all selects visible rows', async () => {
    render(SigmaRulesTable, { ...base, rules: [rule(), rule({ id: 'r2', title: 'Port scan' })] });
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select all rows' }));
    const rows = screen.getAllByRole('checkbox', { name: 'Select row' });
    expect(rows).toHaveLength(2);
    for (const cb of rows) expect(cb).toHaveAttribute('data-state', 'checked');
  });

  it('clicking the Hits header sorts', async () => {
    render(SigmaRulesTable, { ...base, rules: [rule()] });
    const header = screen.getByRole('columnheader', { name: /Hits \(7d\)/ });
    expect(header).toHaveAttribute('aria-sort', 'none');
    await fireEvent.click(within(header).getByRole('button'));
    expect(header).toHaveAttribute('aria-sort', 'ascending');
    await fireEvent.click(within(header).getByRole('button'));
    expect(header).toHaveAttribute('aria-sort', 'descending');
  });
});

describe('SigmaRulesTable, real state of a rule', () => {
  it('shows whether the rule can match', () => {
    render(SigmaRulesTable, {
      ...base,
      rules: [
        rule({
          readiness: { state: 'no_logs', missing: [], projects: 1, totalProjects: 1, checkedAt: '2026-10-01T00:00:00.000Z' },
        }),
      ],
    });
    expect(screen.getAllByRole('button', { name: 'No matching logs: details for Suspicious login' }).length).toBeGreaterThan(0);
  });

  it('says that a rule that is not supported cannot run', () => {
    render(SigmaRulesTable, { ...base, rules: [rule({ supported: false, enabled: false, state: 'off' })] });
    expect(stateField('State of Suspicious login (not supported, cannot run)')).toHaveTextContent('Off');
  });

  it('marks tuned and quiet rules', () => {
    render(SigmaRulesTable, {
      ...base,
      rules: [
        rule({
          quietUntil: new Date(Date.now() + 3_600_000).toISOString(),
          override: {
            level: 'low', projectIds: null, notes: null, emailRecipients: null, channelIds: null,
            sourceLevel: 'high', sourceLevelChanged: false, updatedAt: '2026-10-01T00:00:00.000Z', updatedBy: null,
          },
        }),
      ],
    });
    expect(screen.getAllByText('Tuned').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Quiet until/).length).toBeGreaterThan(0);
  });
});

describe('SigmaRulesTable, a count that is not applied', () => {
  it('says so, explains it and leaves the rule switchable', async () => {
    render(SigmaRulesTable, { ...base, rules: [{ ...rule({ supported: false, enabled: false }), ignoresCount: true }] });
    expect(stateField()).not.toBeDisabled();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Ignores the count: what it means for Suspicious login' })[0]);
    expect(await screen.findByText(/fires on every single one/)).toBeInTheDocument();
  });

  it('marks a rule that could not be evaluated on some logs', () => {
    render(SigmaRulesTable, { ...base, rules: [rule({ evaluationErrors: 1234 })] });
    expect(screen.getAllByText(/Not evaluated on 1,234 logs/).length).toBeGreaterThan(0);
  });
});
