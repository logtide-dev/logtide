import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../../queue/connection.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../queue/connection.js')>();
  return { ...actual, createQueue: vi.fn(() => ({ add })) };
});

import type { MetricAlertConfig, MetricQueryResponse } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { databaseNotices, offerLeftovers } from '../../../modules/alerts/hand-over.js';
import { alertsService } from '../../../modules/alerts/service.js';
import type { AlertEvaluationResult } from '../../../modules/alerts/types.js';
import { metricQueryService } from '../../../modules/metrics/query/service.js';
import { alertNotificationJobKey } from '../../../queue/jobs/alert-evaluation.js';
import { processAlertNotification } from '../../../queue/jobs/alert-notification.js';
import { createTestAlertRule, createTestContext } from '../../helpers/factories.js';
import { getRuleRow } from './lifecycle-test-helpers.js';
import { clearSpans, seedSpans, spanConfig, spanRule } from './span-test-helpers.js';

const T0 = new Date('2026-12-16T10:00:30.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

const metricConfig: MetricAlertConfig = {
  query: {
    projectIds: null,
    queries: [{ id: 'A', metricName: 'cpu', aggregation: 'avg', filters: [], groupBy: [{ scope: 'resource', key: 'host.name' }] }],
    formulas: [], interval: 'auto', compareTo: 'none', display: 'lines',
  },
  condition: 'above', threshold: 0.9, window: '5m', forEvaluations: 1, severity: 'critical',
};

interface Alert {
  id: string;
  organizationId: string;
  projectId: string;
  /** From now on the rule breaches, or does not. */
  breach(yes: boolean): Promise<void>;
  /** One pass; without `deliver` it is one that dies before it reaches the queue. */
  pass(minute: number, deliver?: (results: AlertEvaluationResult[]) => Promise<void>): Promise<AlertEvaluationResult[]>;
  /** Notices a run of it gives. */
  notices: number;
}

async function logAlert(o: Parameters<typeof createTestAlertRule>[0] = {}): Promise<Alert> {
  const ctx = await createTestContext();
  const rule = await createTestAlertRule({ organizationId: ctx.organization.id, projectId: ctx.project.id, name: 'Burst', threshold: 1, timeWindow: 5, level: ['error'], ...o });
  return {
    id: rule.id, organizationId: ctx.organization.id, projectId: ctx.project.id, notices: 1,
    breach: async (yes) => void vi.spyOn(reservoir, 'count').mockResolvedValue({ count: yes ? 9 : 0 }),
    pass: (minute, deliver) => alertsService.checkAlertRules({ now: at(minute), deliver }),
  };
}

async function metricAlert(): Promise<Alert> {
  const ctx = await createTestContext();
  const rule = await alertsService.createAlertRule({
    organizationId: ctx.organization.id, name: 'CPU high', level: [], threshold: 0, timeWindow: 0, alertType: 'metric', emailRecipients: [], metricConfig,
  });
  let value = 0;
  vi.spyOn(metricQueryService, 'run').mockImplementation(async (req) => {
    const series = ['web-1', 'web-2'].map((host) => {
      const points = [];
      for (let t = Date.parse(req.from); t < Date.parse(req.to); t += 60_000) points.push({ t: new Date(t).toISOString(), v: value });
      return { id: `A|${host}`, queryId: 'A', labels: { 'host.name': host }, name: host, unit: '1', comparison: false, points, stats: { min: value, avg: value, max: value, last: value } };
    });
    return { interval: '1m', warnings: [], queries: [{ id: 'A', seriesTotal: 2, seriesShown: 2, metricType: 'gauge', unit: '1' }], series } as unknown as MetricQueryResponse;
  });
  return {
    id: rule.id, organizationId: ctx.organization.id, projectId: ctx.project.id, notices: 2,
    breach: async (yes) => void (value = yes ? 0.95 : 0.1),
    pass: (minute, deliver) => alertsService.checkAlertRules({ now: at(minute), deliver }),
  };
}

async function spanAlert(): Promise<Alert> {
  const { rule, scope } = await spanRule(spanConfig());
  return {
    id: rule.id, ...scope, notices: 1,
    async breach(yes) {
      await clearSpans(scope.projectId);
      // In the window of every minute of a test.
      for (let m = -3; m <= 6; m++) await seedSpans(scope, [{ at: at(m), count: 12, durationMs: yes ? 600 : 50 }]);
    },
    pass: (minute, deliver) => alertsService.checkSpanAlertRules({ now: at(minute), deliver }),
  };
}

const saved = async () => (await sql<{ job_key: string }>`SELECT job_key FROM alert_pending_notices ORDER BY id`.execute(db)).rows.map((r) => r.job_key);
/** The time a notice belongs to who saved it is over. */
const leaseOver = () => sql`UPDATE alert_pending_notices SET offer_after = now() - interval '1 second'`.execute(db);
const keys = (results: AlertEvaluationResult[]) => results.map(alertNotificationJobKey);
const refuse = () => Promise.reject(new Error('queue down'));

let sent: AlertEvaluationResult[];
const deliver = async (results: AlertEvaluationResult[]) => void sent.push(...results);

beforeEach(() => {
  sent = [];
  add.mockReset().mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => void vi.restoreAllMocks());

describe.each([['log', logAlert], ['metric', metricAlert], ['span', spanAlert]] as const)('a %s rule', (kind, make) => {
  it('a worker that dies before the queue: the next passes bring the trigger and the resolve, once and in order', async () => {
    const alert = await make();
    await alert.breach(true);
    const fired = await alert.pass(0);
    expect(fired).toHaveLength(alert.notices);
    expect(await saved()).toEqual(keys(fired));

    // Who saved it may still be at it.
    await alert.pass(1, deliver);
    expect(sent).toEqual([]);
    await alert.breach(false);
    const resolved = await alert.pass(2);
    expect(resolved.map((r) => r.kind)).toEqual(fired.map(() => 'resolved'));

    await leaseOver();
    await alert.pass(3, deliver);
    expect(keys(sent)).toEqual([...keys(fired), ...keys(resolved)]);
    // Also the incident, which was opened after the notice was saved.
    expect(fired[0]).toMatchObject({ incident_id: expect.any(String) });
    expect(sent).toEqual([...fired, ...resolved]);

    await leaseOver();
    await alert.pass(4, deliver);
    expect(sent).toHaveLength(2 * alert.notices);
    expect(await saved()).toEqual([]);
  });

  it('a queue that refuses: the next pass brings it, and what follows waits for it', async () => {
    const alert = await make();
    await alert.breach(true);
    const fired = await alert.pass(0, refuse);
    expect(await saved()).toHaveLength(alert.notices);
    await alert.breach(false);
    let calls = 0;
    const resolved = await alert.pass(1, async (results) => {
      // Refuses the trigger again, and would take the resolve.
      if (results[0].kind !== 'resolved') { calls++; throw new Error('queue down'); }
      sent.push(...results);
    });
    expect(calls).toBeGreaterThan(0);
    expect(sent).toEqual([]);
    await leaseOver();
    await alert.pass(2, deliver);
    expect(keys(sent)).toEqual([...keys(fired), ...keys(resolved)]);
    expect(await saved()).toEqual([]);
  });

  it('when all goes well it is sent once and nothing is left', async () => {
    const alert = await make();
    await alert.breach(true);
    const fired = await alert.pass(0, deliver);
    expect(sent).toEqual(fired);
    expect(await saved()).toEqual([]);
    await alert.pass(1, deliver);
    expect(sent).toHaveLength(alert.notices);
  });

  it('switched off while the queue refuses: the pending trigger is dropped, the resolve goes out later', async () => {
    const alert = await make();
    await alert.breach(true);
    await alert.pass(0, deliver);
    await sql`UPDATE alert_rules SET renotify_minutes = 1 WHERE id = ${alert.id}`.execute(db);
    expect((await alert.pass(1, refuse)).map((r) => r.kind)).toEqual(Array(alert.notices).fill('renotify'));
    add.mockRejectedValue(new Error('queue down'));
    await alertsService.updateAlertRule(alert.id, alert.organizationId, { enabled: false });
    sent = [];
    await leaseOver();
    await alert.pass(2, deliver);
    expect(sent.map((r) => r.kind)).toEqual(Array(alert.notices).fill('resolved'));
    expect(sent[0]).toMatchObject({ incident_id: expect.any(String) });
    expect(await saved()).toEqual([]);
  });

  it.each(['rule', 'project', 'organization'])('nothing is sent for a deleted %s', async (what) => {
    const alert = await make();
    await alert.breach(true);
    await alert.pass(0);
    if (what === 'rule') await alertsService.deleteAlertRule(alert.id, alert.organizationId);
    if (what === 'organization') await db.updateTable('organizations').set({ deleted_at: new Date() }).where('id', '=', alert.organizationId).execute();
    if (what === 'project') {
      // A rule of the whole organization outlives a project.
      if (!(await getRuleRow(alert.id)).project_id) return;
      await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', alert.projectId).execute();
    }
    await leaseOver();
    await alert.breach(false);
    await offerLeftovers(databaseNotices, kind === 'span', deliver);
    expect(sent).toEqual([]);
    expect(await saved()).toEqual([]);
  });
});

describe('what is left behind', () => {
  it('two workers offer it once', async () => {
    const alert = await logAlert();
    await alert.breach(true);
    const fired = await alert.pass(0);
    await leaseOver();
    const slowly = async (results: AlertEvaluationResult[]) => {
      await new Promise((r) => setTimeout(r, 50));
      sent.push(...results);
    };
    await Promise.all([1, 2, 3].map(() => offerLeftovers(databaseNotices, false, slowly)));
    expect(keys(sent)).toEqual(keys(fired));
  });

  it('a queue that is down is not asked for every one of them, and all get their turn', async () => {
    for (let i = 0; i < 5; i++) await logAlert();
    vi.spyOn(reservoir, 'count').mockResolvedValue({ count: 9 });
    await alertsService.checkAlertRules({ now: at(0) });
    await leaseOver();
    const asked: string[] = [];
    const down = async (results: AlertEvaluationResult[]) => {
      asked.push(...keys(results));
      throw new Error('queue down');
    };
    await offerLeftovers(databaseNotices, false, down);
    expect(asked).toHaveLength(3);
    await offerLeftovers(databaseNotices, false, down);
    expect(new Set(asked).size).toBe(5);
  });

  it('a notice is reached only through its own organization', async () => {
    const mine = await logAlert();
    await mine.breach(true);
    await mine.pass(0);
    await leaseOver();
    const other = await createTestContext();
    const rule = await getRuleRow(mine.id);
    const foreign = { ...rule, organization_id: other.organization.id };
    expect((await databaseNotices.claim(foreign, [], true)).take).toEqual([]);
    const [key] = await saved();
    await databaseNotices.accepted(foreign, key);
    expect(await saved()).toEqual([key]);
  });
});

describe('the job', () => {
  it('clears the notice when it starts, and one that was already sent is not sent again', async () => {
    const alert = await logAlert();
    await alert.breach(true);
    const [fired] = await alert.pass(0);
    const job = { data: fired as Parameters<typeof processAlertNotification>[0]['data'] };
    const told = async () => (await db.selectFrom('notifications').select('id').where('organization_id', '=', alert.organizationId).execute()).length;
    await processAlertNotification(job);
    expect(await saved()).toEqual([]);
    expect(await told()).toBe(1);
    await processAlertNotification(job);
    const history = await db.selectFrom('alert_history').innerJoin('alert_rules', 'alert_rules.id', 'alert_history.rule_id')
      .select('alert_history.notified').where('alert_rules.organization_id', '=', alert.organizationId).executeTakeFirstOrThrow();
    // An email that failed is reported in the history and may be tried again.
    expect(await told()).toBe(history.notified ? 1 : 2);
  });
});

describe('migration 113', () => {
  it('runs twice', async () => {
    const text = readFileSync(new URL('../../../../migrations/113_alert_pending_notices.sql', import.meta.url), 'utf8');
    const alert = await logAlert();
    await alert.breach(true);
    await alert.pass(0);
    await db.transaction().execute(async (trx) => void (await sql.raw(text).execute(trx)));
    expect(await saved()).toHaveLength(1);
  });
});
