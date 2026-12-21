import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { db } from '../../../database/index.js';
import { getIngestionStats } from '../../../modules/admin/ingestion-stats.js';
import { createTestContext, createTestProject } from '../../helpers/factories.js';

const NOW = new Date('2026-12-10T10:30:00.000Z');
const at = (minutesAgo: number) => new Date(NOW.getTime() - minutesAgo * 60_000);

describe('getIngestionStats', () => {
  beforeEach(async () => {
    await db.deleteFrom('metering_events').execute();
  });
  afterAll(async () => {
    await db.deleteFrom('metering_events').execute();
  });

  async function seed() {
    const { organization, project } = await createTestContext();
    const other = await createTestProject({ organizationId: organization.id });
    const row = (project_id: string, type: string, quantity: number, time: Date) => ({
      time, organization_id: organization.id, project_id, type, quantity, metadata: null,
    });
    await db.insertInto('metering_events').values([
      row(project.id, 'logs.ingested.events', 10, at(5)),
      row(project.id, 'logs.ingested.bytes', 1000, at(5)),
      row(project.id, 'logs.ingested.events', 20, at(180)),
      row(other.id, 'spans.ingested', 7, at(10)),
      row(other.id, 'spans.ingested.bytes', 5000, at(10)),
      row(other.id, 'metrics.ingested.datapoints', 3, at(10)),
      row(project.id, 'logs.ingested.events', 40, at(25 * 60)),
      row(other.id, 'ingestion.spans_sampled_out', 9, at(10)),
      row(project.id, 'ingestion.spans_sampled_out', 2, at(10)),
      row(project.id, 'storage.snapshot', 999_999, at(10)),
    ]).execute();
    return { organization, project, other };
  }

  it('sums every signal for the range, the previous one and the last hour', async () => {
    await seed();
    const s = await getIngestionStats('24h', NOW);
    expect(s.current).toEqual({
      logs: { events: 30, bytes: 1000 },
      spans: { events: 7, bytes: 5000 },
      metrics: { events: 3, bytes: 0 },
    });
    expect(s.previous.logs.events).toBe(40);
    expect(s.lastHour.logs.events).toBe(10);
  });

  it('places volumes in gapless UTC buckets', async () => {
    await seed();
    const s = await getIngestionStats('24h', NOW);
    expect(s.timeline).toHaveLength(24);
    expect(s.timeline[0].bucket).toBe('2026-12-09T11:00:00.000Z');
    const byBucket = new Map(s.timeline.map((t) => [t.bucket, t]));
    expect(byBucket.get('2026-12-10T10:00:00.000Z')).toMatchObject({ logs: { events: 10 }, spans: { events: 7, bytes: 5000 } });
    expect(byBucket.get('2026-12-10T07:00:00.000Z')?.logs.events).toBe(20);
  });

  it.each([['7d', 28], ['30d', 30]] as const)('%s has %i buckets', async (range, buckets) => {
    expect((await getIngestionStats(range, NOW)).timeline).toHaveLength(buckets);
  });

  it('ranks projects and organizations by bytes of all signals', async () => {
    const { organization, project, other } = await seed();
    const s = await getIngestionStats('24h', NOW);
    expect(s.projects.map((p) => p.id)).toEqual([other.id, project.id]);
    expect(s.projects[0]).toMatchObject({
      name: other.name, organizationName: organization.name, spans: 7, metrics: 3, bytes: 5000,
      lastReceivedAt: at(10).toISOString(),
    });
    expect(s.organizations).toHaveLength(1);
    expect(s.organizations[0]).toMatchObject({ id: organization.id, logs: 30, bytes: 6000 });
  });

  it('reports problems with the projects they come from, outside the volumes', async () => {
    const { other, project } = await seed();
    const s = await getIngestionStats('24h', NOW);
    expect(s.problems.find((p) => p.type === 'ingestion.spans_sampled_out')).toEqual({
      type: 'ingestion.spans_sampled_out',
      count: 11,
      projects: [
        { id: other.id, name: other.name, count: 9 },
        { id: project.id, name: project.name, count: 2 },
      ],
    });
  });
});
