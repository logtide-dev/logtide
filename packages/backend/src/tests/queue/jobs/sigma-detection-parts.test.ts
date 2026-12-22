/**
 * A batch that takes long is spread over jobs: every log is judged and stored
 * once, whatever the queue or the database does in between.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const queue = vi.hoisted(() => ({ jobs: [] as any[], refuses: 0 }));
vi.mock('../../../queue/connection.js', () => ({
  createQueue: () => ({
    add: async (_name: string, data: any, options?: any) => {
      if (queue.refuses > 0) {
        queue.refuses--;
        throw new Error('queue refused');
      }
      // as both backends keep it
      queue.jobs.push({ data: JSON.parse(JSON.stringify(data)), options });
    },
  }),
}));

import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { organizationLimit, SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { db } from '../../../database/index.js';
import { createTestContext, createTestSigmaRule } from '../../helpers/factories.js';

const limit = { ...organizationLimit };
let orgId: string;
let projectId: string;

beforeEach(async () => {
  queue.jobs = [];
  queue.refuses = 0;
  // every job stops after its first log
  organizationLimit.totalMs = -1;
  const context = await createTestContext();
  orgId = context.organization.id;
  projectId = context.project.id;
  for (const title of ['one', 'two']) {
    await createTestSigmaRule({
      organizationId: orgId,
      projectId,
      title,
      logsource: { product: 'any' },
      detection: { selection: { level: 'error' }, condition: 'selection' },
    });
  }
});
afterEach(() => {
  Object.assign(organizationLimit, limit);
  vi.restoreAllMocks();
});

const idOf = (i: number) => `00000000-0000-4000-8000-00000000000${i}`;
const logs = () =>
  Array.from({ length: 5 }, (_, i) => ({ id: idOf(i), message: `m${i}`, level: 'error', service: 's', time: new Date() }));
const first = (timestamp: unknown = new Date()) => ({
  id: '7',
  timestamp,
  data: { logs: logs(), organizationId: orgId, projectId } as any,
});

/** Runs what is queued until nothing is; returns how many jobs that took. */
async function drain(): Promise<number> {
  let ran = 0;
  for (let job; (job = queue.jobs.shift()); ) {
    if (!job.data.logs) continue; // a notice
    expect(++ran).toBeLessThan(20);
    await processSigmaDetection({ id: `n${ran}`, timestamp: new Date(), data: job.data });
  }
  return ran;
}

async function expectEachOnce() {
  const rows = await db.selectFrom('detection_events').select(['log_id', 'sigma_rule_id']).where('organization_id', '=', orgId).execute();
  expect(rows).toHaveLength(10);
  expect(new Set(rows.map((r) => `${r.log_id} ${r.sigma_rule_id}`)).size).toBe(10);
}

describe('a Sigma batch spread over jobs', () => {
  it.each([
    ['BullMQ gives', Date.now()],
    ['graphile-worker gives', new Date()],
  ])('stores every detection once, with the job time %s', async (_name, timestamp) => {
    await processSigmaDetection(first(timestamp));
    const next = queue.jobs.find((j) => j.data.logs)!;
    expect(next.options).toBeUndefined();
    expect(Object.keys(next.data).sort()).toEqual(['logs', 'organizationId', 'projectId', 'retry', 'spent']);
    expect(next.data.logs.map((l: any) => l.id)).toEqual([1, 2, 3, 4].map(idOf));
    expect(next.data.retry).toEqual({ jobId: '7', queuedAt: new Date(timestamp).toISOString(), count: 0 });
    expect(await drain()).toBe(4);
    await expectEachOnce();
  });

  it('goes on in the same job when the queue refuses the rest', async () => {
    const add = vi.spyOn(SigmaDetectionEngine, 'evaluateBatch');
    queue.refuses = 1_000;
    await processSigmaDetection(first());
    expect(add).toHaveBeenCalledTimes(5);
    expect(queue.jobs).toEqual([]);
    await expectEachOnce();
  });

  it('stores nothing twice when the first job runs again after handing over', async () => {
    await processSigmaDetection(first());
    await processSigmaDetection(first());
    await drain();
    await expectEachOnce();
  });

  it('tries again only the logs not stored yet', async () => {
    await processSigmaDetection(first());
    const next = queue.jobs.find((j) => j.data.logs)!;
    queue.jobs = [];
    vi.spyOn(SigmaDetectionEngine, 'evaluateBatch').mockRejectedValueOnce(new Error('database gone'));
    await processSigmaDetection({ id: '8', timestamp: new Date(), data: next.data });
    expect(queue.jobs).toHaveLength(1);
    expect(queue.jobs[0].options.delay).toBeGreaterThan(0);
    expect(queue.jobs[0].data.retry).toMatchObject({ jobId: '7', count: 1 });
    expect(queue.jobs[0].data.logs).toHaveLength(4);
    await drain();
    await expectEachOnce();
  });

  it('judges a job of the earlier format whole when its time is enough', async () => {
    Object.assign(organizationLimit, limit);
    await processSigmaDetection({ data: first().data });
    expect(queue.jobs.filter((j) => j.data.logs)).toEqual([]);
    await expectEachOnce();
  });
});
