import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogInput } from '@logtide/shared';
import { context } from '@logtide/shared/context';

const { queued } = vi.hoisted(() => ({ queued: [] as Array<{ queue: string; data: any }> }));
vi.mock('../../../queue/connection.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createQueue: (queue: string) => ({
    add: async (_name: string, data: unknown) => {
      queued.push({ queue, data: structuredClone(data) });
      return {};
    },
  }),
}));

import { db } from '../../../database/index.js';
import { reservoir, reservoirReady } from '../../../database/reservoir.js';
import { capabilities, quotaFlagCache } from '../../../capabilities/index.js';
import { hooks } from '../../../hooks/index.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { correlationService } from '../../../modules/correlation/service.js';
import { ingestionService } from '../../../modules/ingestion/service.js';
import { PipelineExecutor } from '../../../modules/log-pipeline/pipeline-executor.js';
import { pipelineService } from '../../../modules/log-pipeline/service.js';
import type { PipelineStep } from '../../../modules/log-pipeline/types.js';
import { metering } from '../../../modules/metering/index.js';
import type { MeteringEvent } from '../../../modules/metering/index.js';
import { piiMaskingService } from '../../../modules/pii-masking/service.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { createTestAlertRule, createTestContext, createTestSigmaRule } from '../../helpers/factories.js';
import { PIPELINE_RECORDS as records } from '../../../../../reservoir/src/conformance/fixtures/pipeline-records.js';

const STATUS: PipelineStep = { type: 'grok', pattern: 'status %{INT:http_status:int}' };
const LOGIN: PipelineStep = { type: 'grok', pattern: 'password=%{NOTSPACE:pwd} user_id=%{NOTSPACE:user_id} status %{INT:http_status:int}' };
const LOGIN_LINE = 'password=hunter2 user_id=alice42 status 500';

describe('pipelines at ingestion', () => {
  let organizationId: string;
  let projectId: string;
  let events: MeteringEvent[];

  beforeAll(async () => {
    await reservoirReady;
  });

  beforeEach(async () => {
    hooks.clear();
    quotaFlagCache.clear();
    await db.deleteFrom('log_identifiers').execute();
    await db.deleteFrom('pii_masking_rules').execute();
    const ctx = await createTestContext();
    organizationId = ctx.organization.id;
    projectId = ctx.project.id;
    queued.length = 0;
    events = [];
    vi.spyOn(metering, 'record').mockImplementation((e) => void events.push(e));
  });

  afterEach(() => {
    hooks.clear();
    vi.restoreAllMocks();
  });

  const log = (message: string, over: Partial<LogInput> = {}): LogInput => ({
    time: new Date(),
    service: 'api',
    level: 'info',
    message,
    ...over,
  });
  const pipeline = (...steps: PipelineStep[]) =>
    pipelineService.create({ organizationId, projectId, name: 'p', steps });
  const mask = (name: string, regexPattern: string, action: 'redact' | 'hash' = 'redact') =>
    piiMaskingService.createRule(organizationId, { name, displayName: name, patternType: 'custom', regexPattern, action });
  const stored = async () => {
    const rows = await db.selectFrom('logs').select(['id', 'message', 'metadata']).where('project_id', '=', projectId).execute();
    return new Map(rows.map((r) => [r.message, { id: r.id, metadata: r.metadata as Record<string, unknown> | null }]));
  };
  const identifiers = () =>
    db.selectFrom('log_identifiers').select(['log_id', 'identifier_type', 'identifier_value']).where('project_id', '=', projectId).execute();
  const jobs = (queue: string) => queued.filter((q) => q.queue === queue).map((q) => q.data);
  const billed = () => events.filter((e) => e.type === 'logs.ingested.bytes').map((e) => e.quantity);
  const failures = () => events.filter((e) => e.type === 'ingestion.pipeline_failed').map((e) => [e.quantity, e.metadata]);

  it('stores the extracted fields, also for logs without metadata', async () => {
    await pipeline(STATUS);
    const logs = [
      log('a status 200'),
      log('b status 201', { metadata: null as unknown as undefined }),
      log('c status 202', { metadata: { http_status: 'old', kept: 1 } }),
      log('d nothing here'),
    ];
    const sent = structuredClone(logs);

    expect(await ingestionService.ingestLogs(logs, projectId)).toEqual({ received: 4, rejected: [] });

    const rows = await stored();
    expect(rows.get('a status 200')?.metadata).toEqual({ http_status: 200 });
    expect(rows.get('b status 201')?.metadata).toEqual({ http_status: 201 });
    expect(rows.get('c status 202')?.metadata).toEqual({ http_status: 202, kept: 1 });
    expect(rows.get('d nothing here')?.metadata).toBeNull();
    expect(logs).toEqual(sent);
    expect(failures()).toEqual([]);
  });

  // The other half is in packages/reservoir: every engine keeps these records as they are.
  it('produces the records and identifiers of the conformance fixture', async () => {
    await pipelineService.create({
      organizationId,
      projectId,
      name: 'p',
      steps: [
        { type: 'grok', pattern: 'password=%{NOTSPACE:pwd} user=%{NOTSPACE:user_id} status %{INT:http_status:int}' },
        { type: 'parser', parser: 'logfmt' },
        { type: 'parser', parser: 'json' },
      ],
    });
    await mask('pw', 'password=\\S+');
    const handed = vi.spyOn(reservoir, 'ingestReturning');

    // What each log was before the pipeline and the masking.
    const sent = records.map((r, i) =>
      log(i === 0 ? 'password=hunter2 user=alice42 status 500' : r.message, {
        service: r.service,
        level: r.level as LogInput['level'],
        ...(i === 3 ? { metadata: r.metadata, trace_id: r.traceId } : {}),
      })
    );
    expect(await ingestionService.ingestLogs(sent, projectId)).toEqual({ received: 4, rejected: [] });

    const rows = await stored();
    // Identifiers are stored after the answer.
    const expected = records.flatMap((r) => r.identifiers).length;
    await vi.waitFor(async () => expect(await identifiers()).toHaveLength(expected));
    const found = await identifiers();
    const got = handed.mock.calls[0][0].map((record) => ({
      message: record.message,
      service: record.service,
      level: record.level,
      metadata: record.metadata,
      ...(record.traceId ? { traceId: record.traceId } : {}),
      identifiers: found
        .filter((f) => f.log_id === rows.get(record.message)?.id)
        .map((f) => [f.identifier_type, f.identifier_value])
        .sort(),
    }));
    expect(got).toEqual(records);
  });

  it('runs pipeline, masking, fields, identifiers, hook and storage in this order', async () => {
    await pipeline(STATUS);
    await mask('pw', 'password=\\S+');
    const order: string[] = [];
    const track = (name: string, target: any, method: string) => {
      const original = target[method].bind(target);
      vi.spyOn(target, method).mockImplementation((...args: unknown[]) => {
        order.push(name);
        return original(...args);
      });
    };
    track('pipeline', PipelineExecutor, 'executeBatch');
    track('masking', piiMaskingService, 'maskLogBatch');
    track('fields', piiMaskingService, 'applyRules');
    track('identifiers', correlationService, 'extractStorableIdentifiers');
    hooks.register('beforeIngest', async () => void order.push('hook'));
    track('storage', reservoir, 'ingestReturning');

    await ingestionService.ingestLogs([log(LOGIN_LINE)], projectId);
    expect(order.filter((step, i) => order.indexOf(step) === i)).toEqual([
      'pipeline', 'masking', 'fields', 'identifiers', 'hook', 'storage',
    ]);
  });

  it('gives Sigma and error parsing the extracted fields, with nothing masked in them', async () => {
    await pipeline(LOGIN);
    await mask('pw', 'password=\\S+');
    await ingestionService.ingestLogs([log(LOGIN_LINE, { level: 'error' })], projectId);
    await vi.waitFor(() => expect(jobs('exception-parsing')).toHaveLength(1));

    const metadata = { pwd: '[REDACTED]', user_id: 'alice42', http_status: 500 };
    const [row] = [...(await stored()).values()];
    expect(row.metadata).toEqual(metadata);
    expect(jobs('sigma-detection')[0].logs[0]).toMatchObject({ id: row.id, metadata });
    expect(jobs('exception-parsing')[0].logs[0]).toMatchObject({ id: row.id, metadata });
    expect(JSON.stringify(queued)).not.toContain('hunter2');
    expect(jobs('log-pipeline')).toEqual([]);
  });

  it('fires a Sigma rule and an alert on an extracted field', async () => {
    await pipeline(STATUS);
    await createTestSigmaRule({
      organizationId,
      projectId,
      logsource: {},
      detection: { selection: { http_status: 503 }, condition: 'selection' },
    });
    const rule = await createTestAlertRule({ organizationId, projectId, threshold: 1, level: ['error'] });
    await db.updateTable('alert_rules').set({ query: 'http_status:503' }).where('id', '=', rule.id).where('organization_id', '=', organizationId).execute();

    await ingestionService.ingestLogs([log('status 503', { level: 'error' }), log('status 200', { level: 'error' })], projectId);
    await vi.waitFor(() => expect(jobs('sigma-detection')).toHaveLength(1));
    await processSigmaDetection({ data: jobs('sigma-detection')[0] });

    const detections = await db.selectFrom('detection_events').select('log_id').where('organization_id', '=', organizationId).execute();
    expect(detections).toEqual([{ log_id: (await stored()).get('status 503')!.id }]);
    const triggered = await alertsService.checkAlertRules();
    expect(triggered.map((t) => t.log_count)).toEqual([1]);
  });

  it('does not run the pipeline for an organization over its quota', async () => {
    await pipeline(STATUS);
    await db
      .insertInto('organization_entitlements')
      .values({ organization_id: organizationId, capability: 'ingestion.max_events_monthly', enabled: null, limit_value: 1 })
      .execute();
    capabilities.invalidate(organizationId);
    quotaFlagCache.setOrgFlags(organizationId, { 'ingestion.max_events_monthly': true });
    const run = vi.spyOn(PipelineExecutor, 'executeBatch');

    await expect(
      context.runAsSystem('test', () =>
        context.with({ organizationId }, () => ingestionService.ingestLogs([log('status 200')], projectId))
      )
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(run).not.toHaveBeenCalled();
  });

  describe('failures never cost a log', () => {
    it('the configuration cannot be read', async () => {
      vi.spyOn(pipelineService, 'getForProject').mockRejectedValue(new Error('db down'));
      expect((await ingestionService.ingestLogs([log('status 200'), log('b')], projectId)).received).toBe(2);
      expect(failures()).toEqual([[2, { pipelineId: null, stepIndex: null, reason: 'error' }]]);
    });

    it('a step fails: one event for each step and reason, nothing of the log in it', async () => {
      const { id } = await pipeline({ type: 'grok', pattern: '^(a|aa)+%{INT:never}$' }, STATUS);
      const slow = `${'a'.repeat(60)}b status 200`;
      expect((await ingestionService.ingestLogs([log(slow)], projectId)).received).toBe(1);
      expect((await stored()).get(slow)?.metadata).toEqual({ http_status: 200 });
      expect(failures()).toEqual([[1, { pipelineId: id, stepIndex: 0, reason: 'timeout' }]]);
    });

    it('the extracted fields cannot be masked', async () => {
      const { id } = await pipeline(STATUS);
      await mask('pw', 'password=\\S+');
      vi.spyOn(piiMaskingService, 'applyRules').mockImplementation(() => {
        throw new Error('hunter2');
      });
      expect((await ingestionService.ingestLogs([log('status 200')], projectId)).received).toBe(1);
      expect((await stored()).get('status 200')?.metadata).toBeNull();
      expect(failures()).toEqual([[1, { pipelineId: id, stepIndex: 0, reason: 'error' }]]);
      expect(JSON.stringify(events)).not.toContain('hunter2');
    });
  });

  it('asks for the logs again when the masking rules cannot be read, and stores nothing', async () => {
    await pipeline(STATUS);
    const rules = vi.spyOn(piiMaskingService, 'getRuleSet').mockRejectedValue(new Error('db down'));
    await expect(ingestionService.ingestLogs([log('status 200')], projectId)).rejects.toMatchObject({ statusCode: 503 });
    expect((await stored()).size).toBe(0);
    rules.mockRestore();
    expect((await ingestionService.ingestLogs([log('status 200')], projectId)).received).toBe(1);
  });

  it('keeps fields and identifiers on their log when masking rejects one', async () => {
    await pipeline(STATUS);
    await mask('pw', 'password=\\S+');
    const real = piiMaskingService.maskLogBatch.bind(piiMaskingService);
    vi.spyOn(piiMaskingService, 'maskLogBatch').mockImplementation(async (...args) => {
      await real(...args);
      return [0];
    });
    const result = await ingestionService.ingestLogs([log('uid=u0 status 200'), log('uid=u1 status 201')], projectId);
    expect(result).toEqual({ received: 1, rejected: [{ index: 0, reason: 'pii_masking_failed' }] });
    const rows = await stored();
    expect([...rows].map(([m, r]) => [m, r.metadata])).toEqual([['uid=u1 status 201', { http_status: 201 }]]);
    await vi.waitFor(async () => expect((await identifiers()).map((i) => i.identifier_value)).toEqual(['u1']));
  });

  describe('billing', () => {
    const batch = () => [
      log(LOGIN_LINE, { time: '2026-12-01T00:00:00.000Z' as unknown as Date, metadata: { http_status: 'overwritten' } }),
      log('status 200', { time: '2026-12-01T00:00:00.000Z' as unknown as Date }),
    ];

    it.each([false, true])('bills the same bytes with and without a pipeline (masking: %s)', async (masking) => {
      if (masking) await mask('pw', 'password=\\S+');
      await ingestionService.ingestLogs(batch(), projectId);
      const expected = batch();
      if (masking) expected[0].message = expected[0].message.replace('password=hunter2', '[REDACTED_PW]');
      expect(billed()).toHaveLength(1);
      await pipeline(LOGIN, STATUS);
      await ingestionService.ingestLogs(batch(), projectId);
      expect(billed()[1]).toBe(billed()[0]);
      if (!masking) expect(billed()[0]).toBe(Buffer.byteLength(JSON.stringify(expected)));
    });

    it('gives hooks the size without the extracted fields, and bills records a hook copied without them', async () => {
      const sizes: number[] = [];
      hooks.register('beforeIngest', async (ctx) => {
        sizes.push(ctx.byteSize);
        ctx.records = ctx.records.map((r) => ({ ...r }));
      });
      const plain = () => [log('status 200', { time: new Date(0), metadata: { a: 1 } })];
      await ingestionService.ingestLogs(plain(), projectId);
      await pipeline(STATUS);
      await ingestionService.ingestLogs(plain(), projectId);
      expect(sizes[1]).toBe(sizes[0]);
      expect(billed()[1]).toBe(billed()[0]);
    });
  });

  it('keeps fields, bytes and identifiers on the right log when a hook drops and reorders', async () => {
    await pipeline(STATUS);
    hooks.register('beforeIngest', async (ctx) => {
      ctx.records = ctx.records.slice(1).reverse();
    });
    const logs = [0, 1, 2].map((i) => log(`uid=user${i} status 20${i}`, { time: new Date(1_800_000_000_000 - i) }));
    await ingestionService.ingestLogs(logs, projectId);

    const rows = await stored();
    expect(rows.size).toBe(2);
    await vi.waitFor(async () => expect(await identifiers()).toHaveLength(2));
    await vi.waitFor(() => expect(jobs('sigma-detection')).toHaveLength(1));
    const byLog = new Map((await identifiers()).map((i) => [i.log_id, i.identifier_value]));
    for (const i of [1, 2]) {
      const row = rows.get(`uid=user${i} status 20${i}`)!;
      expect(row.metadata).toEqual({ http_status: 200 + i });
      expect(byLog.get(row.id)).toBe(`user${i}`);
      expect(jobs('sigma-detection')[0].logs).toContainEqual(
        expect.objectContaining({ id: row.id, message: `uid=user${i} status 20${i}`, metadata: { http_status: 200 + i } })
      );
    }
    expect(billed()).toEqual([Buffer.byteLength(JSON.stringify([logs[2], logs[1]]))]);
  });

  describe('identifiers', () => {
    it('are taken from extracted fields', async () => {
      await pipeline({ type: 'grok', pattern: 'by %{NOTSPACE:user_id}' });
      await ingestionService.ingestLogs([log('done by bob77')], projectId);
      await vi.waitFor(async () =>
        expect(await identifiers()).toEqual([expect.objectContaining({ identifier_type: 'user_id', identifier_value: 'bob77' })])
      );
    });

    it('never hold a masked value, without a pipeline too', async () => {
      await mask('uid', 'alice\\d+');
      await ingestionService.ingestLogs([log('uid=alice42 request_id=abcdef123456')], projectId);
      await vi.waitFor(async () => expect((await identifiers()).map((i) => i.identifier_value)).toEqual(['abcdef123456']));
    });

    it('link two logs by the hash of a masked value', async () => {
      await mask('uid', 'alice\\d+', 'hash');
      await ingestionService.ingestLogs([log('one uid=alice42'), log('two uid=alice42')], projectId);
      await vi.waitFor(async () => expect(await identifiers()).toHaveLength(2));
      const values = (await identifiers()).map((i) => i.identifier_value);
      expect(values[0]).toMatch(/^\[HASH:/);
      expect(values[1]).toBe(values[0]);
    });
  });

  it('copies nothing without a pipeline and without rules', async () => {
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const run = vi.spyOn(PipelineExecutor, 'executeBatch');
    await ingestionService.ingestLogs([log('plain', { metadata: { a: { b: 1 } } })], projectId);
    const calls = clone.mock.calls.length;
    await vi.waitFor(() => expect(jobs('sigma-detection')).toHaveLength(1));
    // The queue double clones the one job it gets.
    expect(calls).toBeLessThanOrEqual(1);
    expect(run).not.toHaveBeenCalled();
    expect((await stored()).get('plain')?.metadata).toEqual({ a: { b: 1 } });
  });
});
