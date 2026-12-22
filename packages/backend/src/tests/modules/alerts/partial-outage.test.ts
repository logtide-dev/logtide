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
