import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../../queue/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../queue/connection.js')>();
  return { ...actual, createQueue: vi.fn(() => ({ add })) };
});

import type { MetricAlertConfig, MetricQueryResponse, MetricSeries } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { MAX_INTERNAL_RAW_SERIES, metricQueryService, PARTIAL_RESULT_NOTE } from '../../../modules/metrics/query/service.js';
import type { AlertEvaluationResult } from '../../../modules/alerts/types.js';
import { createTestContext, createTestProject } from '../../helpers/factories.js';
import { getRuleRow } from './lifecycle-test-helpers.js';

const INCIDENT_ID = '11111111-1111-4111-8111-111111111111';

let NOW: Date;
const plus = (t: Date, minutes: number) => new Date(t.getTime() + minutes * 60_000);
const run = (t: Date): Promise<AlertEvaluationResult[]> => alertsService.checkAlertRules({ now: t });

let runSpy: ReturnType<typeof vi.spyOn>;
let openSpy: ReturnType<typeof vi.spyOn>;
let resolveSpy: ReturnType<typeof vi.spyOn>;
let retitleSpy: ReturnType<typeof vi.spyOn>;

/** Values per group for the next query runs: { 'web-1': 0.95 } or { '': 0.95 } when ungrouped. */
let values: Record<string, number | null> = {};
/** Warnings of the next query responses. */
let warnings: string[] = [];

/** One point per minute of the queried range (the lead step included). */
function series(host: string, value: number | null, from: number, to: number): MetricSeries {
  const labels: Record<string, string> = host ? { 'host.name': host } : {};
  const points: MetricSeries['points'] = [];
  for (let t = from; t < to; t += 60_000) points.push({ t: new Date(t).toISOString(), v: value });
  return {
    id: `A|${host}`,
    queryId: 'A',
    labels,
    name: host || 'cpu',
    unit: '1',
    comparison: false,
    points,
    stats: { min: value, avg: value, max: value, last: value },
  };
}

function response(req?: { from: string; to: string }): MetricQueryResponse {
  const to = req ? Date.parse(req.to) : Date.now();
  const from = req ? Date.parse(req.from) : to - 2 * 60_000;
  return {
    interval: '1m',
    warnings,
    queries: [{ id: 'A', seriesTotal: 1, seriesShown: 1, metricType: 'gauge', unit: '1' }],
    series: Object.entries(values).map(([host, v]) => series(host, v, from, to)),
  };
}

function config(o: Partial<MetricAlertConfig> = {}, grouped = false, projectIds: string[] | null = null): MetricAlertConfig {
  return {
    query: {
      projectIds,
      queries: [
        {
          id: 'A',
          metricName: 'system.cpu.utilization',
          aggregation: 'avg',
          filters: [],
          groupBy: grouped ? [{ scope: 'resource', key: 'host.name' }] : [],
        },
      ],
      formulas: [],
      interval: 'auto',
      compareTo: 'none',
      display: 'lines',
    },
    condition: 'above',
    threshold: 0.9,
    window: '5m',
    forEvaluations: 1,
    severity: 'critical',
    ...o,
  };
}

async function metricRule(cfg: MetricAlertConfig, o: { renotifyMinutes?: number | null } = {}) {
  const ctx = await createTestContext();
  const rule = await alertsService.createAlertRule({
    organizationId: ctx.organization.id,
    name: 'CPU high',
    level: [],
    threshold: 0,
    timeWindow: 0,
    alertType: 'metric',
    emailRecipients: [],
    metricConfig: cfg,
    renotifyMinutes: o.renotifyMinutes ?? null,
  });
  return { ...ctx, rule };
}

async function instances(ruleId: string, organizationId: string) {
  return db
    .selectFrom('alert_metric_instances')
    .selectAll()
    .where('rule_id', '=', ruleId)
    .where('organization_id', '=', organizationId)
    .orderBy('group_key')
    .execute();
}

async function history(ruleId: string) {
  return db
    .selectFrom('alert_history')
    .innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
    .select(['alert_history.id', 'alert_history.metric_metadata', 'alert_history.log_count'])
    .where('alert_history.rule_id', '=', ruleId)
    .orderBy('alert_history.triggered_at')
    .execute();
}

beforeEach(() => {
  const d = new Date();
  d.setSeconds(30, 0);
  NOW = d;
  values = {};
  warnings = [];
  add.mockReset().mockResolvedValue(undefined);
  runSpy = vi.spyOn(metricQueryService, 'run').mockImplementation(async (req) => response(req));
  openSpy = vi
    .spyOn(incidentsService, 'openOrUpdateFromSource')
    .mockResolvedValue({ incident: { id: INCIDENT_ID } as never, created: true });
  resolveSpy = vi.spyOn(incidentsService, 'resolveFromSource').mockResolvedValue({ id: INCIDENT_ID } as never);
  retitleSpy = vi.spyOn(incidentsService, 'setSeverityFromSource').mockResolvedValue(null);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('metric rule creation', () => {
  it('stores the definition with neutral log columns', async () => {
    const { rule, project } = await metricRule(config({}, false, null));
    expect(rule).toMatchObject({ alertType: 'metric', level: [], threshold: 0, timeWindow: 5, projectId: null });
    expect(rule.metricConfig).toMatchObject({ threshold: 0.9, window: '5m', severity: 'critical' });
    void project;
  });
});

describe('metric rule evaluation (ungrouped)', () => {
  it('queries the last full minutes of the window plus a lead step, every group, at 1 minute', async () => {
    const { rule, organization, project } = await metricRule(config());
    values = { '': 0.5 };
    await run(NOW);
    expect(runSpy).toHaveBeenCalledTimes(1);
    const req = runSpy.mock.calls[0][0] as Record<string, any>;
    const to = Math.floor(NOW.getTime() / 60_000) * 60_000;
    expect(req).toMatchObject({
      organizationId: organization.id,
      projectIds: [project.id],
      interval: '1m',
      compareTo: 'none',
      from: new Date(to - 6 * 60_000).toISOString(),
      to: new Date(to).toISOString(),
      internal: { unfoldedGroups: true },
    });
    expect((await getRuleRow(rule.id)).state).toBe('ok');
  });

  it('every window is evaluated exactly once, also when a pass crosses a minute', async () => {
    const rules = [await metricRule(config()), await metricRule(config()), await metricRule(config())];
    const base = Math.floor(NOW.getTime() / 60_000) * 60_000;
    const windows = new Map<string, number[]>();
    vi.useFakeTimers({ toFake: ['Date'], now: base });
    runSpy.mockImplementation(async (req) => {
      const { organizationId, to } = req as { organizationId: string; to: string };
      windows.set(organizationId, [...(windows.get(organizationId) ?? []), (Date.parse(to) - base) / 60_000]);
      vi.setSystemTime(Date.now() + 8_000);
      return response(req);
    });
    try {
      for (let minute = 0; minute < 8; minute++) {
        vi.setSystemTime(base + minute * 60_000 + 50_000);
        await alertsService.checkAlertRules();
      }
    } finally {
      vi.useRealTimers();
    }
    for (const { organization } of rules) {
      const seen = windows.get(organization.id)!;
      expect(seen).toEqual(seen.map((_, i) => seen[0] + i));
      expect(seen.length).toBeGreaterThanOrEqual(8);
    }
  });

  it.each([
    ['the rule itself', async (id: string, organizationId: string, enabled: boolean) => void (await alertsService.updateAlertRule(id, organizationId, { enabled }))],
    ['what it follows (linked Sigma rules, packs)', async (id: string, organizationId: string, enabled: boolean) =>
      void (await db.transaction().execute((trx) => alertsService.switchWithin(trx, id, organizationId, enabled)))],
  ])('a rule that was off does not fire for the time it was off: switched with %s', async (_name, turn) => {
    const { rule, organization } = await metricRule(config({ forEvaluations: 2 }));
    const base = Math.floor(NOW.getTime() / 60_000) * 60_000;
    const asked: number[] = [];
    runSpy.mockImplementation(async (req) => {
      const minute = (Date.parse((req as { to: string }).to) - base) / 60_000;
      asked.push(minute);
      values = { '': minute >= 2 && minute <= 9 ? 0.95 : 0.1 };
      return response(req);
    });
    await run(NOW);
    await turn(rule.id, organization.id, false);
    expect(await run(plus(NOW, 5))).toEqual([]);
    await turn(rule.id, organization.id, true);
    expect(await run(plus(NOW, 10))).toEqual([]);
    expect(await run(plus(NOW, 11))).toEqual([]);
    expect(asked).toEqual([0, 10, 11]);
    // Saving a rule that is on already loses nothing.
    await turn(rule.id, organization.id, true);
    await run(plus(NOW, 13));
    expect(asked).toEqual([0, 10, 11, 12, 13]);
  });

  it('breaches before a hole do not count with those after it, and the owner sees the hole', async () => {
    const { rule, organization } = await metricRule(config({ forEvaluations: 3 }));
    const base = Math.floor(NOW.getTime() / 60_000) * 60_000;
    runSpy.mockImplementation(async (req) => {
      const minute = (Date.parse((req as { to: string }).to) - base) / 60_000;
      values = { '': [0, 1, 58].includes(minute) ? 0.95 : 0.1 };
      return response(req);
    });
    await run(NOW);
    await run(plus(NOW, 1));
    expect((await alertsService.getAlertRule(rule.id, organization.id))!.lastGap).toBeNull();
    expect(await run(plus(NOW, 60))).toEqual([]);
    expect((await alertsService.getAlertRule(rule.id, organization.id))!.lastGap).toEqual({
      from: plus(NOW, 1).toISOString(),
      to: plus(NOW, 58).toISOString(),
    });
  });

  it('a hole ends the count also when the first window after it has no data', async () => {
    const { rule, organization } = await metricRule(config({ forEvaluations: 3 }));
    values = { '': 0.95 };
    await run(NOW);
    await run(plus(NOW, 1));
    values = {};
    await run(plus(NOW, 60));
    expect(await instances(rule.id, organization.id)).toEqual([]);
    values = { '': 0.95 };
    expect(await run(plus(NOW, 61))).toEqual([]);
    expect(await instances(rule.id, organization.id)).toMatchObject([{ consecutive_breaches: 1 }]);
  });

  it.each([[0, 20], [0, 50], [1, 0], [2, 0]])('two workers whose clocks differ by %i min %i s count each minute once', async (minutes, seconds) => {
    const { rule, organization } = await metricRule(config({ forEvaluations: 100 }));
    values = { '': 0.95 };
    for (let minute = 0; minute < 10; minute++) {
      await run(plus(NOW, minute));
      await run(new Date(plus(NOW, minute + minutes).getTime() + seconds * 1000));
    }
    const asked = runSpy.mock.calls.map(([req]) => (req as { to: string }).to);
    expect(new Set(asked).size).toBe(asked.length);
    expect(await instances(rule.id, organization.id)).toMatchObject([{ consecutive_breaches: asked.length }]);
  });

  it('an edit of the definition starts the count again, saving the same one does not', async () => {
    values = { '': 0.95 };
    const cfg = config({ forEvaluations: 3 });
    const { rule, organization } = await metricRule(cfg);
    await run(NOW);
    await run(plus(NOW, 1));
    await alertsService.updateAlertRule(rule.id, organization.id, { name: 'Renamed', metricConfig: { ...cfg } });
    expect(await instances(rule.id, organization.id)).toMatchObject([{ consecutive_breaches: 2 }]);
    await alertsService.updateAlertRule(rule.id, organization.id, { metricConfig: { ...cfg, threshold: 0.5 } });
    expect(await run(plus(NOW, 2))).toEqual([]);
    expect(await run(plus(NOW, 3))).toEqual([]);
    expect((await run(plus(NOW, 4))).map((r) => r.kind)).toEqual(['triggered']);
  });

  it('fires after N breaching runs, stays quiet while firing, resolves once', async () => {
    const { rule, organization } = await metricRule(config({ forEvaluations: 2 }));
    values = { '': 0.95 };

    expect(await run(NOW)).toEqual([]);
    expect(await instances(rule.id, organization.id)).toMatchObject([{ state: 'ok', consecutive_breaches: 1 }]);

    const fired = await run(plus(NOW, 1));
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({
      kind: 'triggered',
      rule_id: rule.id,
      alert_type: 'metric',
      threshold: 0.9,
      time_window: 5,
      incident_id: INCIDENT_ID,
      metric: {
        query_id: 'A',
        source: 'system.cpu.utilization',
        value: 0.95,
        unit: '1',
        condition: 'above',
        labels: {},
        group_key: '',
      },
    });
    const rows = await history(rule.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].metric_metadata).toMatchObject({ value: 0.95, window: '5m' });
    expect(openSpy).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'CPU high', severity: 'critical', sourceId: rule.id })
    );
    expect((await getRuleRow(rule.id)).state).toBe('firing');

    expect(await run(plus(NOW, 2))).toEqual([]);

    values = { '': 0.3 };
    const resolved = await run(plus(NOW, 3));
    expect(resolved).toEqual([
      expect.objectContaining({
        kind: 'resolved',
        alert_type: 'metric',
        incident_id: INCIDENT_ID,
        firing_since: plus(NOW, 1).toISOString(),
        metric: expect.objectContaining({ value: 0.3 }),
      }),
    ]);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(resolveSpy).toHaveBeenCalledWith(expect.objectContaining({ reason: 'recovered' }));
    expect((await getRuleRow(rule.id)).state).toBe('ok');
    expect(await instances(rule.id, organization.id)).toEqual([]);
  });

  it('a missing series is no data: the pending count is held, neither counted nor reset', async () => {
    const { rule, organization } = await metricRule(config({ forEvaluations: 2 }));
    values = { '': 0.95 };
    await run(NOW);
    values = {};
    expect(await run(plus(NOW, 1))).toEqual([]);
    expect(await instances(rule.id, organization.id)).toMatchObject([{ state: 'ok', consecutive_breaches: 1 }]);
    values = { '': 0.95 };
    expect(await run(plus(NOW, 2))).toEqual([expect.objectContaining({ kind: 'triggered' })]);
  });

  it('no data never resolves a firing rule by itself', async () => {
    const { rule, organization } = await metricRule(config(), { renotifyMinutes: 5 });
    values = { '': 0.95 };
    expect(await run(NOW)).toHaveLength(1);

    // Series gone, then present with null points: held, no re-notify either.
    values = {};
    for (let m = 1; m <= 12; m++) {
      if (m === 6) values = { '': null };
      expect(await run(plus(NOW, m))).toEqual([]);
    }
    expect((await getRuleRow(rule.id)).state).toBe('firing');
    expect(await instances(rule.id, organization.id)).toMatchObject([{ state: 'firing', last_value: 0.95 }]);
    expect(resolveSpy).not.toHaveBeenCalled();

    // Data back on the good side: resolves.
    values = { '': 0.1 };
    expect(await run(plus(NOW, 13))).toEqual([expect.objectContaining({ kind: 'resolved' })]);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect((await getRuleRow(rule.id)).state).toBe('ok');
  });

  it('resolves a firing instance with reason no_data after 10 evaluations and 60 minutes, and the incident with it', async () => {
    const { rule, organization } = await metricRule(config());
    values = { '': 0.95 };
    expect(await run(NOW)).toHaveLength(1);

    values = {};
    // Streak starts at minute 1 and reaches 60 minutes at minute 61, long after 10 evaluations.
    for (let minute = 1; minute <= 60; minute++) {
      expect(await run(plus(NOW, minute))).toEqual([]);
    }
    expect(await instances(rule.id, organization.id)).toMatchObject([
      { state: 'firing', no_data_evaluations: 60 },
    ]);
    expect(resolveSpy).not.toHaveBeenCalled();

    const out = await run(plus(NOW, 61));
    expect(out).toEqual([
      expect.objectContaining({
        kind: 'resolved',
        incident_id: INCIDENT_ID,
        metric: expect.objectContaining({ reason: 'no_data', value: 0.95, group_key: '' }),
      }),
    ]);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    // The incident records the same reason as the notification (N10).
    expect(resolveSpy).toHaveBeenCalledWith(expect.objectContaining({ sourceId: rule.id, reason: 'no_data' }));
    expect((await getRuleRow(rule.id)).state).toBe('ok');
    expect(await instances(rule.id, organization.id)).toEqual([]);
  });

  it('does not resolve on no data before the time bound, however many runs', async () => {
    const { rule } = await metricRule(config());
    values = { '': 0.95 };
    await run(NOW);
    values = {};
    for (let m = 1; m <= 30; m++) expect(await run(plus(NOW, m))).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('firing');
  });

  it('data returning resets the no data streak', async () => {
    const { rule, organization } = await metricRule(config());
    values = { '': 0.95 };
    await run(NOW);
    values = {};
    for (let m = 1; m <= 5; m++) await run(plus(NOW, m));
    expect(await instances(rule.id, organization.id)).toMatchObject([{ no_data_evaluations: 5 }]);
    values = { '': 0.97 };
    await run(plus(NOW, 6));
    expect(await instances(rule.id, organization.id)).toMatchObject([{ state: 'firing', no_data_evaluations: 0, no_data_since: null }]);
  });

  it('clears a pending instance after the no data bound without notifying', async () => {
    const { rule, organization } = await metricRule(config({ forEvaluations: 2 }));
    values = { '': 0.95 };
    await run(NOW);
    values = {};
    for (let m = 1; m <= 10; m++) await run(plus(NOW, m * 7));
    expect(await instances(rule.id, organization.id)).toEqual([]);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect((await getRuleRow(rule.id)).state).toBe('ok');
  });

  it('re-notifies on the rule interval', async () => {
    const { rule } = await metricRule(config(), { renotifyMinutes: 10 });
    values = { '': 0.95 };
    await run(NOW);
    expect(await run(plus(NOW, 5))).toEqual([]);
    const again = await run(plus(NOW, 10));
    expect(again).toEqual([expect.objectContaining({ kind: 'renotify', rule_id: rule.id })]);
    expect(await history(rule.id)).toHaveLength(2);
  });

  it('snoozed: fires silently, never suppresses the resolve of a notified episode', async () => {
    const { rule, organization } = await metricRule(config());
    values = { '': 0.95 };
    await alertsService.snoozeAlertRule(rule.id, organization.id, plus(NOW, 60));
    expect(await run(NOW)).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('firing');
    expect(await history(rule.id)).toHaveLength(0);

    // Not notified episode: resolves without a notification.
    values = { '': 0.1 };
    expect(await run(plus(NOW, 1))).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('ok');
  });

  it('two concurrent evaluators apply a run only once', async () => {
    const { rule } = await metricRule(config());
    values = { '': 0.95 };
    const [a, b] = await Promise.all([run(NOW), run(NOW)]);
    expect([...a, ...b].filter((r) => r.rule_id === rule.id)).toHaveLength(1);
    expect(await history(rule.id)).toHaveLength(1);
  });

  it('a failing query skips the rule and keeps its state', async () => {
    const { rule } = await metricRule(config());
    runSpy.mockRejectedValueOnce(new Error('engine down'));
    expect(await run(NOW)).toEqual([]);
    const row = await getRuleRow(rule.id);
    expect(row.state).toBe('ok');
    expect(row.last_evaluated_at).toBeNull();
  });

  it('a query whose projects are all gone reads nothing and resolves', async () => {
    const ctx = await createTestContext();
    const other = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const rule = await alertsService.createAlertRule({
      organizationId: ctx.organization.id,
      name: 'Gone',
      level: [],
      threshold: 0,
      timeWindow: 0,
      alertType: 'metric',
      emailRecipients: [],
      metricConfig: config({}, false, [other.id]),
    });
    expect(rule.projectId).toBe(other.id);
    await db
      .updateTable('projects')
      .set({ deleted_at: new Date() })
      .where('id', '=', other.id)
      .where('organization_id', '=', ctx.organization.id)
      .execute();
    values = { '': 0.95 };
    expect(await run(NOW)).toEqual([]);
    expect(runSpy).not.toHaveBeenCalled();
  });
});

describe('metric rule evaluation (grouped)', () => {
  it('each group is its own instance, labelled in the payload and the incident title', async () => {
    const { rule, organization } = await metricRule(config({}, true));
    values = { 'web-1': 0.95, 'web-2': 0.2 };

    const first = await run(NOW);
    expect(first).toEqual([
      expect.objectContaining({
        kind: 'triggered',
        metric: expect.objectContaining({ labels: { 'host.name': 'web-1' }, group_key: 'host.name=web-1' }),
      }),
    ]);
    expect(openSpy).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'CPU high (host.name=web-1)' }));

    values = { 'web-1': 0.95, 'web-2': 0.97 };
    const second = await run(plus(NOW, 1));
    expect(second).toEqual([
      expect.objectContaining({ kind: 'triggered', metric: expect.objectContaining({ group_key: 'host.name=web-2' }) }),
    ]);
    expect(retitleSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'CPU high (host.name=web-1; host.name=web-2)', severity: 'critical' })
    );
    expect((await instances(rule.id, organization.id)).map((i) => i.state)).toEqual(['firing', 'firing']);

    // web-1 recovers: its own resolve, the incident stays open with web-2.
    values = { 'web-1': 0.1, 'web-2': 0.97 };
    const third = await run(plus(NOW, 2));
    expect(third).toEqual([
      expect.objectContaining({ kind: 'resolved', metric: expect.objectContaining({ group_key: 'host.name=web-1' }) }),
    ]);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(retitleSpy).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'CPU high (host.name=web-2)' }));
    expect((await getRuleRow(rule.id)).state).toBe('firing');

    // web-2 disappears (no data): held, the incident stays open.
    values = { 'web-1': 0.1 };
    expect(await run(plus(NOW, 3))).toEqual([]);
    expect(resolveSpy).not.toHaveBeenCalled();
    expect((await getRuleRow(rule.id)).state).toBe('firing');

    // web-2 comes back below the threshold: last instance resolves, so does the incident.
    values = { 'web-1': 0.1, 'web-2': 0.3 };
    const fifth = await run(plus(NOW, 4));
    expect(fifth).toEqual([
      expect.objectContaining({ kind: 'resolved', metric: expect.objectContaining({ group_key: 'host.name=web-2', value: 0.3 }) }),
    ]);
    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect((await getRuleRow(rule.id)).state).toBe('ok');
  });

  it('below rules: the lowest groups get instances, ranked before any cap', async () => {
    const { rule, organization } = await metricRule(config({ condition: 'below', threshold: 0.05 }, true));
    values = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`h${String(i).padStart(2, '0')}`, i / 100]));
    const fired = await run(NOW);
    // 0.00 .. 0.04 breach (strictly below 0.05).
    expect(fired.map((r) => r.metric?.group_key).sort()).toEqual(
      ['h00', 'h01', 'h02', 'h03', 'h04'].map((h) => `host.name=${h}`)
    );
    expect(await instances(rule.id, organization.id)).toHaveLength(5);
  });

  it('asks the query service to rank by the alert direction with the raised raw series cap', async () => {
    await metricRule(config({ condition: 'below', threshold: 0.05 }, true));
    values = { a: 0.5 };
    await run(NOW);
    const req = runSpy.mock.calls[0][0] as Record<string, any>;
    const to = Math.floor(NOW.getTime() / 60_000) * 60_000;
    expect(req.internal).toEqual({
      unfoldedGroups: true,
      maxRawSeries: MAX_INTERNAL_RAW_SERIES,
      rank: { direction: 'lowest', from: new Date(to - 5 * 60_000).toISOString() },
      engineReads: 2,
      signal: expect.any(AbortSignal),
    });
  });

  it('groups dropped by a cap (partial result) are held, not counted as no data (N4)', async () => {
    const { rule, organization } = await metricRule(config({}, true));
    values = { 'web-1': 0.95, 'web-2': 0.97 };
    expect(await run(NOW)).toHaveLength(2);

    // web-1 is dropped by a cap for 90 minutes: never resolved, no streak.
    values = { 'web-2': 0.97 };
    warnings = [`Query A: more than 500 series, only the 1 highest groups are evaluated ${PARTIAL_RESULT_NOTE}`];
    for (let i = 1; i <= 15; i++) expect(await run(plus(NOW, i * 6))).toEqual([]);
    expect(await instances(rule.id, organization.id)).toMatchObject([
      { group_key: 'host.name=web-1', state: 'firing', no_data_evaluations: 0, no_data_since: null },
      { group_key: 'host.name=web-2', state: 'firing' },
    ]);
    expect(resolveSpy).not.toHaveBeenCalled();

    // Without the partial warning the same absence is no data again.
    warnings = [];
    await run(plus(NOW, 91));
    expect(await instances(rule.id, organization.id)).toMatchObject([
      { group_key: 'host.name=web-1', no_data_evaluations: 1 },
      { group_key: 'host.name=web-2', no_data_evaluations: 0 },
    ]);
  });

  it('a disable while the query runs: the run applies nothing and opens no incident', async () => {
    const { rule, organization } = await metricRule(config());
    values = { '': 0.95 };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const inQuery = new Promise<void>((r) => (started = r));
    runSpy.mockImplementationOnce(async (req) => {
      started();
      await gate;
      return response(req as { from: string; to: string });
    });

    const evaluation = run(NOW);
    await inQuery;
    await alertsService.updateAlertRule(rule.id, organization.id, { enabled: false });
    release();
    expect(await evaluation).toEqual([]);

    expect(openSpy).not.toHaveBeenCalled();
    expect(await instances(rule.id, organization.id)).toEqual([]);
    const row = await getRuleRow(rule.id);
    expect(row).toMatchObject({ state: 'ok', enabled: false });
  });

  it('a disable during the incident phase waits for it, then resolves; no incident is opened afterwards', async () => {
    const { rule, organization } = await metricRule(config());
    values = { '': 0.95 };
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let opening!: () => void;
    const inOpen = new Promise<void>((r) => (opening = r));
    openSpy.mockImplementation(async () => {
      opening();
      await gate;
      order.push('open');
      return { incident: { id: INCIDENT_ID } as never, created: true };
    });
    resolveSpy.mockImplementation(async () => {
      order.push('resolve');
      return { id: INCIDENT_ID } as never;
    });

    const evaluation = run(NOW);
    await inOpen;
    const disable = alertsService.updateAlertRule(rule.id, organization.id, { enabled: false });
    // The disable needs the rule row lock held by the incident phase.
    await new Promise((r) => setTimeout(r, 200));
    expect(order).toEqual([]);
    release();
    await Promise.all([evaluation, disable]);

    expect(order).toEqual(['open', 'resolve']);
    expect(await instances(rule.id, organization.id)).toEqual([]);
    expect(await getRuleRow(rule.id)).toMatchObject({ state: 'ok', enabled: false });

    // A later run of a disabled rule does nothing.
    expect(await run(plus(NOW, 1))).toEqual([]);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('deleting a firing rule resolves its incident first and queues the resolves', async () => {
    const { rule, organization } = await metricRule(config({}, true));
    values = { 'web-1': 0.95 };
    await run(NOW);
    expect(await alertsService.deleteAlertRule(rule.id, organization.id)).toBe(true);
    expect(resolveSpy).toHaveBeenCalledWith(expect.objectContaining({ sourceId: rule.id, reason: 'manual' }));
    expect(add).toHaveBeenCalledTimes(1);
    expect(add.mock.calls[0][1]).toMatchObject({ kind: 'resolved', metric: { group_key: 'host.name=web-1', value: 0.95 } });
    expect(await instances(rule.id, organization.id)).toEqual([]);
    expect(await alertsService.getAlertRule(rule.id, organization.id)).toBeNull();
  });

  it('disabling a firing rule queues one resolve per notified instance and forgets them', async () => {
    const { rule, organization } = await metricRule(config({}, true));
    values = { 'web-1': 0.95, 'web-2': 0.96 };
    await run(NOW);
    await alertsService.updateAlertRule(rule.id, organization.id, { enabled: false });

    expect(add).toHaveBeenCalledTimes(2);
    const jobs = add.mock.calls.map((c) => c[1]);
    expect(jobs.map((j) => j.metric.group_key).sort()).toEqual(['host.name=web-1', 'host.name=web-2']);
    expect(new Set(add.mock.calls.map((c) => c[2].jobKey)).size).toBe(2);
    expect(await instances(rule.id, organization.id)).toEqual([]);
    expect((await getRuleRow(rule.id)).state).toBe('ok');
  });
});
