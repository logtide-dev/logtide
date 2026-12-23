import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { sigmaRoutes } from '../../../modules/sigma/routes.js';
import { sigmaSyncService, SigmaSyncService } from '../../../modules/sigma/sync-service.js';
import { sigmahqClient } from '../../../modules/sigma/github-client.js';
import { syncSelectionSchema } from '../../../modules/sigma/selection.js';
import { createTestContext, createTestSession } from '../../helpers/index.js';

// Never the network.
vi.mock('../../../modules/sigma/github-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../modules/sigma/github-client.js')>();
  return {
    ...actual,
    sigmahqClient: {
      getLatestCommit: vi.fn().mockResolvedValue('commit-abc'),
      fetchRulesByCategory: vi.fn().mockResolvedValue([]),
      fetchRule: vi.fn().mockResolvedValue(''),
    },
  };
});

const done = {
  success: true,
  imported: 0,
  failed: 0,
  skipped: 0,
  unsupported: 0,
  errors: [],
  warnings: [],
  commitHash: 'commit-abc',
};

describe('what a synchronization may be asked for', () => {
  const rules = (n: number) => Array.from({ length: n }, (_, i) => `rules/linux/r${i}.yml`);
  const categories = (n: number) => Array.from({ length: n }, (_, i) => `rules/c${i}`);

  it('takes 200 categories and 5000 rules, and names the limit past them', () => {
    expect(syncSelectionSchema.safeParse({ categories: categories(200), rules: rules(5000) }).success).toBe(true);
    expect(syncSelectionSchema.safeParse({ categories: categories(201) }).error?.issues[0].message).toBe(
      'At most 200 categories',
    );
    expect(syncSelectionSchema.safeParse({ rules: rules(5001) }).error?.issues[0].message).toBe('At most 5000 rules');
  });

  it.each(['rules/linux/a.yml', 'rules-emerging-threats/2024/Exploits/CVE-2024-1/proc_creation_a.yaml'])(
    'takes the rule %s',
    (path) => {
      expect(syncSelectionSchema.safeParse({ rules: [path] }).success).toBe(true);
    },
  );

  it.each([
    'rules/../x.yml',
    '../rules/x.yml',
    'https://example.com/x.yml',
    'file:rules.yml',
    '//example.com/x.yml',
    '/rules/x.yml',
    'rules\\x.yml',
    'rules/x.yml?a=1',
    'rules/x.yml#a',
    'rules/%2e%2e/x.yml',
    'rules/linux/x.txt',
    `rules/${'a'.repeat(510)}.yml`,
    '',
  ])('does not take the rule path %j', (path) => {
    expect(syncSelectionSchema.safeParse({ rules: [path] }).success).toBe(false);
  });
});

describe('POST /api/v1/sigma/sync', () => {
  let app: FastifyInstance;
  let token: string;
  let organizationId: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(sigmaRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    const ctx = await createTestContext();
    organizationId = ctx.organization.id;
    token = (await createTestSession(ctx.user.id)).token;
  });

  const post = (body: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/sigma/sync',
      headers: { Authorization: `Bearer ${token}` },
      payload: { organizationId, ...body },
    });

  it('starts within the limits and not past them', async () => {
    const sync = vi.spyOn(sigmaSyncService, 'syncFromSigmaHQ').mockResolvedValue({ ...done });
    try {
      expect((await post({ selection: { categories: Array(200).fill('linux') } })).statusCode).toBe(200);
      expect(sync).toHaveBeenCalledTimes(1);

      for (const body of [
        { selection: { categories: Array(201).fill('linux') } },
        { selection: { rules: Array(5001).fill('rules/linux/a.yml') } },
        { selection: { rules: ['rules/../../x.yml'] } },
        { category: '../linux' },
      ]) {
        expect((await post(body)).statusCode).toBe(400);
      }
      expect(sync).toHaveBeenCalledTimes(1);
    } finally {
      sync.mockRestore();
    }
  });
});

describe('a selection with repeated entries', () => {
  it('reads each category and each rule once', async () => {
    const ctx = await createTestContext();
    const files = Array.from({ length: 200 }, (_, i) => ({
      path: `rules/linux/r${i}.yml`,
      name: `r${i}.yml`,
      category: 'linux',
      downloadUrl: `rules/linux/r${i}.yml`,
      sha: '',
    }));
    vi.mocked(sigmahqClient.fetchRulesByCategory).mockClear().mockResolvedValue(files);
    vi.mocked(sigmahqClient.fetchRule).mockClear().mockResolvedValue('not a rule');

    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    await new SigmaSyncService().syncFromSigmaHQ({
      organizationId: ctx.organization.id,
      selection: { categories: Array(5000).fill('linux'), rules: Array(5000).fill(files[0].path) },
      autoCreateAlerts: false,
    });

    expect(sigmahqClient.fetchRulesByCategory).toHaveBeenCalledTimes(1);
    expect(sigmahqClient.fetchRule).toHaveBeenCalledTimes(200);
    expect(performance.now() - start).toBeLessThan(20_000);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(200 * 1024 * 1024);
  });
});
