import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogInput } from '@logtide/shared';

const { queued } = vi.hoisted(() => ({ queued: [] as unknown[] }));
vi.mock('../../../queue/connection.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createQueue: () => ({
    add: async (_name: string, data: unknown) => {
      queued.push(structuredClone(data));
      return {};
    },
  }),
}));

import { db } from '../../../database/index.js';
import { reservoirReady } from '../../../database/reservoir.js';
import { ingestionService } from '../../../modules/ingestion/service.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { createTestContext } from '../../helpers/factories.js';

// The top-level hostname of the SDKs is stored under the same masking rules as the metadata.

describe('hostname and masking', () => {
  let organizationId: string;
  let projectId: string;

  beforeAll(async () => {
    await reservoirReady;
  });

  beforeEach(async () => {
    await db.deleteFrom('pii_masking_rules').execute();
    const ctx = await createTestContext();
    organizationId = ctx.organization.id;
    projectId = ctx.project.id;
    queued.length = 0;
  });

  afterEach(() => vi.restoreAllMocks());

  const log = (over: Partial<LogInput> = {}): LogInput => ({
    time: new Date(),
    service: 'api',
    level: 'error',
    message: 'boom',
    ...over,
  });
  const mask = () =>
    piiMaskingService.createRule(organizationId, {
      name: 'names',
      displayName: 'names',
      patternType: 'custom',
      regexPattern: 'jdoe',
      action: 'redact',
    });
  const stored = async () =>
    (await db.selectFrom('logs').select(['metadata']).where('project_id', '=', projectId).execute()).map(
      (row) => row.metadata as Record<string, unknown>,
    );

  it('masks a top-level hostname before anything keeps it', async () => {
    await mask();
    await ingestionService.ingestLogs([log({ hostname: 'jdoe-laptop' })], projectId);

    const [metadata] = await stored();
    expect(metadata.hostname).toContain('-laptop');
    expect(metadata.hostname).not.toContain('jdoe');
    await vi.waitFor(() => expect(queued.length).toBeGreaterThan(0));
    expect(JSON.stringify(queued)).not.toContain('jdoe');
  });

  it('stores a hostname as sent when no rule matches, the metadata one first', async () => {
    await mask();
    await ingestionService.ingestLogs(
      [log({ message: 'one', hostname: 'web-01' }), log({ message: 'two', hostname: 'web-02', metadata: { hostname: 'db-01' } })],
      projectId,
    );

    expect((await stored()).map((m) => m.hostname).sort()).toEqual(['db-01', 'web-01']);
  });
});
