import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import type { SigmaRuleListItem } from '@logtide/shared';

const { goto } = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto }));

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
const status = (label: string) => screen.getByRole('button', { name: `${label}: details for Suspicious login` });
async function rowMenu() {
  await fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Suspicious login' }), { key: 'Enter' });
  return (await screen.findAllByRole('menuitem')).map((i) => i.textContent?.trim());
}

describe('SigmaRulesTable', () => {
  it('for a member the state cannot be changed and rows cannot be selected', async () => {
    render(SigmaRulesTable, { ...base, canManage: false, rules: [rule()] });
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(await rowMenu()).toEqual(['Open']);
  });

  it('for an admin the state can be changed and rows can be selected', async () => {
    const onState = vi.fn();
    render(SigmaRulesTable, { ...base, onState, rules: [rule()] });
    expect(screen.queryAllByRole('checkbox').length).toBeGreaterThan(0);
    expect(await rowMenu()).toEqual(['Open', 'Move to test', 'Make it a draft', 'Turn off']);
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Turn off' }));
    expect(onState).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1' }), 'off');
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

  it('says source and tactics under the name', () => {
    render(SigmaRulesTable, { ...base, rules: [rule()] });
    expect(screen.getByText('Custom · Initial Access, Execution, Impact')).toBeInTheDocument();
  });

  it('leaves out of that line what the person hid', () => {
    render(SigmaRulesTable, { ...base, hidden: ['mitre', 'tags'], rules: [rule()] });
    expect(screen.getByText('Custom')).toBeInTheDocument();
  });

  it('opens the rule from anywhere on the row', async () => {
    render(SigmaRulesTable, { ...base, rules: [rule()] });
    await fireEvent.click(screen.getByText('Custom · Initial Access, Execution, Impact'));
    expect(goto).toHaveBeenCalledWith('/dashboard/security/rules/r1');
  });

  it('names the source', () => {
    render(SigmaRulesTable, {
      ...base,
      rules: [
        rule({ id: 'a', title: 'A', source: 'sigmahq' }),
        rule({ id: 'b', title: 'B', source: 'pack', packId: 'startup-reliability' }),
      ],
      packNames: {},
    });
    expect(screen.getByText(/^SigmaHQ/)).toBeInTheDocument();
    expect(screen.getByText(/^Startup reliability/)).toBeInTheDocument();
  });

  it('shows the state of each rule and what it found in test', () => {
    render(SigmaRulesTable, { ...base, rules: [rule({ state: 'test', enabled: false, testHits7d: 12 })] });
    expect(status('In test')).toBeInTheDocument();
    expect(screen.getAllByText('12 in test').length).toBeGreaterThan(0);
  });

  it('status and actions button have aria-labels containing the rule title', () => {
    render(SigmaRulesTable, { ...base, rules: [rule()] });
    expect(status('Running')).toBeInTheDocument();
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
  it('shows whether the rule can match, and why not on request', async () => {
    render(SigmaRulesTable, {
      ...base,
      rules: [
        rule({
          hits7d: 0,
          testHits7d: 0,
          lastFiredAt: null,
          readiness: { state: 'no_logs', missing: [], projects: 1, totalProjects: 1, checkedAt: '2026-10-01T00:00:00.000Z' },
        }),
      ],
    });
    await fireEvent.click(status('Cannot match: no such logs'));
    expect(await screen.findByRole('link', { name: 'Open log sources' })).toBeInTheDocument();
  });

  it('says that a rule that is not supported cannot run', async () => {
    render(SigmaRulesTable, { ...base, rules: [rule({ supported: false, enabled: false, state: 'off' })] });
    expect(status('Cannot run: not supported')).toBeInTheDocument();
    expect(await rowMenu()).toEqual(['Open', 'Make it a draft']);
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
    expect(screen.getAllByText(/Tuned/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Quiet until/).length).toBeGreaterThan(0);
  });
});

describe('SigmaRulesTable, a count that is not applied', () => {
  it('says so, explains it and leaves the rule switchable', async () => {
    render(SigmaRulesTable, { ...base, rules: [{ ...rule({ supported: false, enabled: false }), ignoresCount: true }] });
    await fireEvent.click(status('Running, fires on every match'));
    expect(await screen.findByText(/fires on every single one/)).toBeInTheDocument();
    expect(await rowMenu()).toContain('Turn off');
  });

  it('marks a rule that could not be evaluated on some logs', async () => {
    render(SigmaRulesTable, { ...base, rules: [rule({ evaluationErrors: 1234 })] });
    await fireEvent.click(status('Running, some logs not checked'));
    expect(await screen.findByText(/Not evaluated on 1,234 logs/)).toBeInTheDocument();
  });
});
