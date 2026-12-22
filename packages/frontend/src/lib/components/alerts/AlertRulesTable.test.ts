import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/svelte';

const { goto } = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$lib/api/notification-routing', () => ({
  notificationRoutingAPI: { preview: vi.fn().mockResolvedValue({ destinations: [], fallback: false }) },
}));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { organizationStore: writable({ currentOrganization: { id: 'org-1' } }) };
});

import { chooseRowAction, openRowMenu } from '$lib/test-utils/row-menu';
import { layoutTables, roomAt, tablesFit, WIDTHS } from '$lib/test-utils/table-width';
import AlertRulesTable from './AlertRulesTable.svelte';
import type { AlertHistory, AlertRule } from '$lib/api/alerts';

function rule(over: Partial<AlertRule> = {}): AlertRule {
  return {
    id: 'r1',
    organizationId: 'org-1',
    projectId: 'p1',
    name: 'High errors',
    enabled: true,
    service: null,
    level: ['error'],
    threshold: 10,
    timeWindow: 5,
    alertType: 'threshold',
    baselineType: null,
    deviationMultiplier: null,
    minBaselineValue: null,
    cooldownMinutes: null,
    sustainedMinutes: null,
    emailRecipients: [],
    webhookUrl: null,
    channelIds: ['c1'],
    metadataFilters: [],
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    ...over,
  };
}

function mount(rules: AlertRule[], extra: Record<string, unknown> = {}) {
  const handlers = {
    onToggle: vi.fn(),
    onEdit: vi.fn(),
    onDuplicate: vi.fn(),
    onDelete: vi.fn(),
    onSnooze: vi.fn(),
    onUnsnooze: vi.fn(),
  };
  render(AlertRulesTable, {
    props: {
      rules,
      history: [] as AlertHistory[],
      projectNames: { p1: 'Web' },
      channels: { c1: { name: '#ops', type: 'slack' }, c2: { name: 'team', type: 'email' }, c3: { name: 'x', type: 'ntfy' }, c4: { name: 'y', type: 'jsm' }, c5: { name: 'z', type: 'webhook' } },
      historyHref: (r: AlertRule) => `/dashboard/alerts?tab=history&rule=${r.id}`,
      loading: false,
      busyIds: [],
      ...handlers,
      ...extra,
    },
  });
  return handlers;
}

afterEach(() => cleanup());

const hoursFromNow = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

describe('AlertRulesTable', () => {
  it('state column shows Firing, OK, Snoozed (with until time) and Off', () => {
    mount([
      rule({ id: 'a', name: 'A', state: 'firing' }),
      rule({ id: 'b', name: 'B', state: 'ok' }),
      rule({ id: 'c', name: 'C', snoozedUntil: hoursFromNow(2) }),
      rule({ id: 'd', name: 'D', enabled: false }),
    ]);
    const badges = screen.getAllByTestId('state-badge').map((b) => b.textContent?.trim());
    expect(badges).toEqual(['Firing', 'OK', 'Snoozed', 'Off']);
    expect(screen.getByText(/^until/)).toBeTruthy();
  });

  it('snoozed and firing shows Snoozed', () => {
    mount([rule({ state: 'firing', snoozedUntil: hoursFromNow(1) })]);
    expect(screen.getByTestId('state-badge').textContent?.trim()).toBe('Snoozed');
  });

  it('disabled and snoozed shows Off', () => {
    mount([rule({ enabled: false, snoozedUntil: hoursFromNow(1) })]);
    expect(screen.getByTestId('state-badge').textContent?.trim()).toBe('Off');
  });

  it('last triggered is a time, or Never', () => {
    mount([
      rule({ id: 'a', name: 'A', lastTriggeredAt: '2026-10-20T10:00:00Z' }),
      rule({ id: 'b', name: 'B', lastTriggeredAt: null }),
    ]);
    const rows = screen.getAllByRole('row');
    expect(rows[1].querySelector('time')).toBeTruthy();
    expect(within(rows[2]).getByText('Never')).toBeTruthy();
  });

  it('24 h triggers comes from countTriggers24h', () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const history = [
      { ruleId: 'a', triggeredAt: recent },
      { ruleId: 'a', triggeredAt: recent },
      { ruleId: 'other', triggeredAt: recent },
    ] as AlertHistory[];
    mount([rule({ id: 'a', name: 'A' }), rule({ id: 'b', name: 'B', triggersLast24h: 7 })], { history });
    const rows = screen.getAllByRole('row');
    expect(within(rows[1]).getByText('2 in 24 h')).toBeTruthy();
    expect(within(rows[2]).getByText('7 in 24 h')).toBeTruthy();
  });

  it('shows the destinations of a rule as marks, their names to screen readers, and how many more', () => {
    mount([rule({ channelIds: ['c1', 'c2'] }), rule({ id: 'b', name: 'B', channelIds: ['c1', 'c2', 'c3', 'c4', 'c5'] })]);
    const [two, five] = screen.getAllByTestId('destination-icons');
    expect(two).toHaveAccessibleName('Notifies #ops (Slack), team (Email)');
    expect(two).not.toHaveTextContent('+');
    expect(five).toHaveTextContent('+2');
  });

  it('a rule without destinations of its own says who is notified', async () => {
    mount([rule({ channelIds: [] })]);
    expect(await screen.findByText('Nobody')).toBeTruthy();
  });

  it('org-wide rule shows All projects', () => {
    mount([rule({ projectId: null })]);
    expect(screen.getByTestId('rule-summary')).toHaveTextContent('All projects, 10 or more errors in 5 min');
  });

  it('rate of change rules carry the Anomaly marker', () => {
    mount([rule({ alertType: 'rate_of_change' })]);
    expect(screen.getByText('Anomaly')).toBeTruthy();
  });

  it('has one menu per row, in words, with the destructive action last', async () => {
    mount([rule()]);
    expect(screen.queryByRole('switch')).toBeNull();
    expect(await openRowMenu('High errors')).toEqual(['Show history', 'Edit', 'Duplicate', 'Snooze...', 'Turn off', 'Delete']);
  });

  it('the menu does what it says', async () => {
    const h = mount([rule()]);
    for (const [action, handler] of [['Edit', h.onEdit], ['Duplicate', h.onDuplicate], ['Turn off', h.onToggle], ['Delete', h.onDelete]] as const) {
      await chooseRowAction('High errors', action);
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it('offers to unsnooze a snoozed rule, and to turn on one that is off', async () => {
    const h = mount([rule({ snoozedUntil: hoursFromNow(1) }), rule({ id: 'b', name: 'B', enabled: false })]);
    await chooseRowAction('High errors', 'Unsnooze');
    expect(h.onUnsnooze).toHaveBeenCalledTimes(1);
    expect(await openRowMenu('B')).toContain('Turn on');
  });

  it('a click on the row opens its history, also for a member', async () => {
    const h = mount([rule()], { canManage: false });
    await fireEvent.click(screen.getByTestId('rule-summary'));
    expect(goto).toHaveBeenCalledWith('/dashboard/alerts?tab=history&rule=r1');
    expect(h.onEdit).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'High errors' })).toHaveAttribute('href', '/dashboard/alerts?tab=history&rule=r1');
    expect(await openRowMenu('High errors')).toEqual(['Show history']);
  });

  it('busy rows disable their actions', async () => {
    mount([rule()], { busyIds: ['r1'] });
    await openRowMenu('High errors');
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('never needs more room than its card', async () => {
    for (const width of WIDTHS.filter((w) => w >= 768)) {
      const undo = layoutTables(() => roomAt(width));
      mount([rule({ lastTriggeredAt: hoursFromNow(-1) })]);
      await waitFor(() => expect(tablesFit(), `at ${width}`).toBe(true));
      cleanup();
      undo();
    }
  });

  describe('span rules (DG05)', () => {
    const spanConfig = {
      measure: 'p95Ms' as const,
      filters: { service: ['api'] },
      groupBy: ['service'],
      condition: 'above' as const,
      threshold: 500,
      window: '5m' as const,
      forEvaluations: 2,
      severity: 'high' as const,
      minSpans: 10,
    };

    it('shows the Span badge and the summary', () => {
      mount([rule({ alertType: 'span', level: [], spanConfig, lastError: null, lastErrorAt: null })]);
      expect(screen.getByTestId('span-badge')).toHaveTextContent('Span');
      expect(screen.getByTestId('span-summary')).toHaveTextContent('p95 duration above 500 ms for 5 minutes, grouped by service');
    });

    it('shows the last failed check, and nothing for a rule without an error', () => {
      mount([
        rule({ id: 'e', name: 'Failing', alertType: 'span', level: [], spanConfig, lastError: 'This query took too long.', lastErrorAt: '2026-12-16T10:00:00Z' }),
        rule({ id: 'f', name: 'Fine', alertType: 'span', level: [], spanConfig, lastError: null, lastErrorAt: null }),
        rule({ id: 'g', name: 'Old payload', alertType: 'span', level: [], spanConfig }),
      ]);
      const errors = screen.getAllByTestId('rule-error');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toHaveTextContent('This query took too long.');
      expect(errors[0].className).toContain('text-destructive-text');
    });

    it('renders the error text as text, not markup', () => {
      mount([rule({ alertType: 'span', level: [], spanConfig, lastError: '<img src=x onerror=alert(1)>', lastErrorAt: null })]);
      expect(document.querySelector('img')).toBeNull();
      expect(screen.getByTestId('rule-error')).toHaveTextContent('<img src=x onerror=alert(1)>');
    });
  });

  it('a log rule that cannot be checked says why, and since when its state is old', () => {
    mount([
      rule({
        state: 'firing',
        lastError: 'The query took too long.',
        lastErrorAt: '2026-12-16T10:00:00Z',
        lastEvaluatedAt: '2026-12-16T09:40:00Z',
      }),
      rule({ id: 'b', name: 'New', alertType: 'rate_of_change', lastError: 'The query failed.', lastErrorAt: null, lastEvaluatedAt: null }),
      rule({ id: 'c', name: 'Fine', state: 'firing', lastError: null, lastEvaluatedAt: '2026-12-16T10:00:00Z' }),
    ]);
    expect(screen.getAllByTestId('rule-error').map((e) => e.textContent)).toEqual([
      expect.stringContaining('The query took too long.'),
      expect.stringContaining('The query failed.'),
    ]);
    const stale = screen.getAllByTestId('state-stale');
    expect(stale).toHaveLength(2);
    expect(stale[0]).toHaveTextContent('as of');
    expect(stale[1]).toHaveTextContent('never checked');
    // It is still shown as firing: nobody saw it recover.
    expect(screen.getAllByText('Firing')).toHaveLength(2);
  });

  it('shows for a day the time a rule was not checked for', () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    mount([
      rule({ lastGap: { from: ago(3), to: ago(2) } }),
      rule({ id: 'b', name: 'Old', lastGap: { from: ago(30), to: ago(29) } }),
      rule({ id: 'c', name: 'None', lastGap: null }),
    ]);
    const gaps = screen.getAllByTestId('rule-gap');
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toHaveTextContent('Not checked from');
  });

  it('Pending is never used here', () => {
    mount([rule({ state: 'firing' }), rule({ id: 'b', name: 'B' })]);
    expect(screen.queryByText('Pending')).toBeNull();
  });
});
