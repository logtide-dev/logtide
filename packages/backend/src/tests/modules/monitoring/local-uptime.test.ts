import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { createTestContext } from '../../helpers/factories.js';
import { getLocalUptimeHistory } from '../../../modules/monitoring/uptime-stats.js';

describe('uptime by the days of a zone', () => {
  let organizationId: string;
  let projectId: string;
  let monitorId: string;
  // Yesterday at 23:30 UTC: already today in Rome, still yesterday in UTC.
  const late = new Date();
  late.setUTCDate(late.getUTCDate() - 2);
  late.setUTCHours(23, 30, 0, 0);
  const next = new Date(late.getTime() + 86_400_000).toISOString().slice(0, 10);

  beforeEach(async () => {
    const ctx = await createTestContext();
    organizationId = ctx.organization.id;
    projectId = ctx.project.id;
    const monitor = await db
      .insertInto('monitors')
      .values({ organization_id: organizationId, project_id: projectId, name: 'api', type: 'http', target: 'https://example.com' })
      .returning('id')
      .executeTakeFirstOrThrow();
    monitorId = monitor.id;
    for (const status of ['up', 'down'] as const) {
      await db
        .insertInto('monitor_results')
        .values({ monitor_id: monitorId, organization_id: organizationId, project_id: projectId, status, time: late })
        .execute();
    }
  });

  it('puts a late check on the next local day', async () => {
    const history = await getLocalUptimeHistory(monitorId, organizationId, 'Europe/Rome');
    expect(history).toEqual({
      timeZone: 'Europe/Rome',
      days: [{ day: next, totalChecks: 2, successfulChecks: 1, uptimePct: 50 }],
    });
  });

  it('has nothing of its own for UTC and for zones off the hour', async () => {
    expect(await getLocalUptimeHistory(monitorId, organizationId, 'UTC')).toBeNull();
    expect(await getLocalUptimeHistory(monitorId, organizationId, 'Asia/Kathmandu')).toBeNull();
  });
});
