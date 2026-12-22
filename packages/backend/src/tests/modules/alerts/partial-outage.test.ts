import { it, expect, afterEach, vi } from 'vitest';
import { QueryTimeoutError } from '@logtide/reservoir';
import { db } from '../../../database/connection.js';
import { reservoir } from '../../../database/reservoir.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { createTestAlertRule, createTestContext } from '../../helpers/factories.js';

// In a file of its own: the pass remembers the outages of the process it runs in.

const T0 = new Date('2026-12-20T10:00:30.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

async function logRule(o: Parameters<typeof createTestAlertRule>[0] = {}) {
  const ctx = await createTestContext();
  const rule = await createTestAlertRule({
    organizationId: ctx.organization.id, projectId: ctx.project.id, threshold: 1, timeWindow: 5, level: ['error'], ...o,
  });
  return { ...ctx, rule };
}

afterEach(() => vi.restoreAllMocks());

it('healthy rules are back soon after an outage of a part of the storage too', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  // 75 times faster than real: a slow query is 30 s in 400 ms.
  const SLOW_MS = 400;
  const always = await logRule({ name: 'elsewhere, never failed' });
  const slow: Array<Awaited<ReturnType<typeof logRule>>> = [];
  for (let i = 0; i < 8; i++) slow.push(await logRule({ name: 'never works' }));
  const healthy: typeof slow = [];
  for (let i = 0; i < 12; i++) healthy.push(await logRule({ name: 'healthy' }));
  const mark = (scenes: typeof slow, failingSince: Date, workedAt: Date | null) =>
    db.updateTable('alert_rules')
      .set({ consecutive_timeouts: 3, last_error: 'x', last_error_at: at(-3), last_evaluated_at: workedAt, metadata: { checks: { failingSince: failingSince.toISOString() } } })
      .where('organization_id', 'in', scenes.map((s) => s.organization.id))
      .execute();
  await mark(slow, at(-600), null);
  await mark(healthy, at(-20), at(-21));
  // Rules elsewhere went on working all the time, so nothing says that there was an outage.
  await db.updateTable('alert_rules').set({ last_evaluated_at: at(-1) }).where('id', '=', always.rule.id)
    .where('organization_id', '=', always.organization.id).execute();
  const never = new Set(slow.map((s) => s.project.id));
  const seen = new Set<string>();
  vi.spyOn(reservoir, 'count').mockImplementation(async ({ projectId }) => {
    if (never.has(projectId as string)) {
      await new Promise((r) => setTimeout(r, SLOW_MS));
      throw new QueryTimeoutError(30_000);
    }
    seen.add(projectId as string);
    return { count: 0 };
  });
  const passes: Array<Promise<unknown>> = [];
  let minute = 0;
  while (minute < 20 && seen.size < healthy.length + 1) {
    passes.push(alertsService.checkAlertRules({ now: at(minute++) }));
    await new Promise((r) => setTimeout(r, 2 * SLOW_MS));
  }
  expect(minute).toBeLessThanOrEqual(4);
  await Promise.all(passes);
}, 40_000);

it('a rule marked while the slow turn of its own organization is going does not wait for the end of it', async () => {
  // Its own day: the pass remembers the outages of the test before.
  const DAY = 24 * 60;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const SLOW_MS = 100;
  const always = await logRule({ name: 'elsewhere, never failed', service: 'fine' });
  const others: Array<Awaited<ReturnType<typeof logRule>>> = [];
  for (let i = 0; i < 3; i++) others.push(await logRule({ name: 'never works' }));
  const mine = await logRule({ name: 'never works' });
  for (const { rule } of [...others, mine]) {
    for (let i = 1; i < 10; i++) {
      await createTestAlertRule({ organizationId: rule.organization_id, projectId: rule.project_id, name: `never works ${i}`, threshold: 1, timeWindow: 5, level: ['error'] });
    }
  }
  await db.updateTable('alert_rules')
    .set({ consecutive_timeouts: 3, last_error: 'x', last_error_at: at(DAY - 5), metadata: { checks: { failingSince: at(DAY - 600).toISOString() } } })
    .where('organization_id', 'in', [...others, mine].map((s) => s.organization.id))
    .execute();
  await db.updateTable('alert_rules').set({ last_evaluated_at: at(DAY - 1) }).where('id', '=', always.rule.id)
    .where('organization_id', '=', always.organization.id).execute();
  const healthy = await createTestAlertRule({
    organizationId: mine.organization.id, projectId: mine.project.id, name: 'healthy', threshold: 1, timeWindow: 5, level: ['error'], service: 'healthy',
  });
  let end = false;
  let first = true;
  vi.spyOn(reservoir, 'count').mockImplementation(async ({ projectId, service }) => {
    if (end || projectId === always.project.id) return { count: 0 };
    if (JSON.stringify(service ?? '').includes('healthy')) {
      if (!first) return { count: 0 };
      first = false;
      throw new QueryTimeoutError(30_000);
    }
    await new Promise((r) => setTimeout(r, SLOW_MS));
    throw new QueryTimeoutError(30_000);
  });
  const failing = async () =>
    (await db.selectFrom('alert_rules').select('last_error').where('id', '=', healthy.id).where('organization_id', '=', mine.organization.id).executeTakeFirstOrThrow()).last_error !== null;
  const passes: Array<Promise<unknown>> = [];
  let minute = 0;
  do {
    passes.push(alertsService.checkAlertRules({ now: at(DAY + minute++) }));
    await new Promise((r) => setTimeout(r, 2 * SLOW_MS));
  } while (minute < 30 && (first || (await failing())));
  end = true;
  await Promise.all(passes);
  // 37 slow rules in one place: waiting for the end of the turn would take 18 minutes.
  expect(minute).toBeLessThanOrEqual(6);
}, 40_000);
