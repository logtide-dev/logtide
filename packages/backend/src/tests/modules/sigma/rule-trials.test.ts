import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Worker } from 'node:worker_threads';

const threads = vi.hoisted(() => ({ made: [] as Worker[] }));
vi.mock('node:worker_threads', async (orig) => {
  const actual = (await orig()) as typeof import('node:worker_threads');
  class Kept extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof Worker>) {
      super(...args);
      // The regex guard has one of its own.
      if ((args[1]?.env as NodeJS.ProcessEnv | undefined)?.LOGTIDE_RULE_THREAD) threads.made.push(this);
    }
  }
  return { ...actual, Worker: Kept };
});

import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { Refused } from '../../../modules/sigma/refused.js';
import { runInRuleThread } from '../../../modules/sigma/rule-thread.js';
import { tryLeftSamples, trySamples } from '../../../modules/sigma/rule-samples.js';
import * as trials from '../../../modules/sigma/rule-trials.js';
import { createTestContext, createTestLog, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';
import { createOrgMemberWithSession } from '../../helpers/roles.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await build({ logger: false });
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
afterEach(() => vi.restoreAllMocks());

async function tenant() {
  const ctx = await createTestContext();
  const orgId = ctx.organization.id;
  const owner = (await createTestSession(ctx.user.id)).token;
  const member = (await createOrgMemberWithSession(orgId, 'member')).token;
  const post = (url: string, body: object, token = member) =>
    app.inject({
      method: 'POST', url: `/api/v1/sigma${url}`, headers: { authorization: `Bearer ${token}` }, payload: { organizationId: orgId, ...body },
    });
  return { orgId, projectId: ctx.project.id, owner, post };
}

const yamlOf = (values: string[]) =>
  `title: T\nlogsource:\n  product: linux\ndetection:\n  s:\n    f|contains: [${values.join(',')}]\n  condition: s\n`;
/** Goes over the time of one evaluation on COSTLY_LOG. */
const COSTLY = yamlOf(Array.from({ length: 8000 }, (_, i) => `z${i.toString(36)}`));
const COSTLY_LOG = { message: 'm', product: 'linux', f: Array(10_000).fill(1) };
const PLAIN = { yaml: yamlOf(['needle']), samples: [{ log: { message: 'm', product: 'linux', f: 'a needle' } }] };
const last = () => threads.made[threads.made.length - 1];
const gone = (worker: Worker) => new Promise((resolve) => worker.once('exit', resolve));

describe('rules tried because somebody asked', () => {
  it('never run on the thread that serves requests, and wait in line', { timeout: 120_000 }, async () => {
    const a = await tenant();
    const own = await createTestSigmaRule({ organizationId: a.orgId, logsource: { product: 'linux' }, detection: { s: { f: 'x' }, condition: 's' } });
    await createTestLog({ projectId: a.projectId, service: 'linux', metadata: { product: 'linux', f: 'a needle' } });
    const here = vi.spyOn(SigmaDetectionEngine, 'matchRule');

    const tried = await a.post('/samples/try', PLAIN);
    expect(tried.json().results).toEqual([{ matched: true, error: null, matchedFields: { f: 'a needle' }, excepted: false }]);
    const preview = await a.post('/preview', { yaml: PLAIN.yaml, range: '24h' });
    expect(preview.json()).toMatchObject({ scanned: 1, matches: 1 });
    const added = await app.inject({
      method: 'POST', url: `/api/v1/sigma/rules/${own.id}/samples`, headers: { authorization: `Bearer ${a.owner}` },
      payload: { organizationId: a.orgId, log: PLAIN.samples[0].log, shouldMatch: true },
    });
    expect(added.json().sample).toMatchObject({ lastMatched: false, passed: false });
    expect((await a.post(`/rules/${own.id}/samples/run`, { yaml: PLAIN.yaml })).json().samples[0]).toMatchObject({ lastMatched: true, passed: true });
    expect((await a.post(`/rules/${own.id}/samples/run`, {})).json().samples[0]).toMatchObject({ lastMatched: false, passed: false });
    expect(here).not.toHaveBeenCalled();

    // Ten at once: one runs, some wait, the others are told in plain words. Never an error of ours.
    const costly = { yaml: COSTLY, samples: [{ log: COSTLY_LOG }] };
    const answers = await Promise.all(Array.from({ length: 10 }, () => a.post('/samples/try', costly)));
    const codes = answers.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1 + trials.TRIAL_LIMITS.waitingEach);
    expect(codes.filter((c) => c === 429)).toHaveLength(10 - 1 - trials.TRIAL_LIMITS.waitingEach);
    expect(answers.find((r) => r.statusCode === 429)!.json().error).toBe(
      'Other sample logs of this organization are being tried, try again in a moment'
    );
    expect(here).not.toHaveBeenCalled();
    expect(threads.made.length).toBeLessThanOrEqual(trials.TRIAL_LIMITS.places);
  });

  it('refusals of the rule and of the log keep their answers', async () => {
    const a = await tenant();
    const invalid = await a.post('/samples/try', { ...PLAIN, yaml: 'title: nothing' });
    expect([invalid.statusCode, invalid.json().error]).toEqual([400, 'Invalid rule']);
    const unsupported = await a.post('/samples/try', { ...PLAIN, yaml: PLAIN.yaml.replace('condition: s', 'condition: s and missing') });
    expect([unsupported.statusCode, unsupported.json().error]).toEqual([400, 'This rule is not supported']);
    expect(unsupported.json().problems.length).toBeGreaterThan(0);
    const large = await a.post('/samples/try', { ...PLAIN, samples: [{ log: 'x'.repeat(65 * 1024) }] });
    expect([large.statusCode, large.json().error]).toEqual([400, 'The log is larger than 64 KiB']);
  });

  it('the preview of a mapping is for owners, and only of their organization', async () => {
    const [a, b] = [await tenant(), await tenant()];
    for (const t of [a, b]) {
      await createTestSigmaRule({ organizationId: t.orgId, logsource: { product: 'linux' }, detection: { s: { 'message|contains': 'needle' }, condition: 's' } });
      await createTestLog({ projectId: t.projectId, service: 'shop', message: 'a needle' });
    }
    const body = { servicePattern: 'shop', targets: [{ product: 'linux' }] };
    expect((await a.post('/logsource/preview', body)).statusCode).toBe(403);
    expect((await a.post('/logsource/preview', body, a.owner)).json()).toMatchObject({ rulesWoken: 1, sampleLogs: 1, detections: 1 });
    expect((await a.post('/logsource/preview', { ...body, projectId: b.projectId }, a.owner)).statusCode).toBe(404);
    const [one, two] = await Promise.all([a.post('/logsource/preview', body, a.owner), a.post('/logsource/preview', body, a.owner)]);
    expect([one.statusCode, two.statusCode].sort()).toEqual([200, 429]);
  });

  it('samples that cannot be tried after a change say so, and the change stays', async () => {
    const a = await tenant();
    const own = await createTestSigmaRule({ organizationId: a.orgId });
    await db
      .insertInto('sigma_rule_samples')
      .values({ organization_id: a.orgId, sigma_rule_id: own.id, log: JSON.stringify({ message: 'm' }), should_match: true, last_matched: true, last_checked_at: new Date() } as never)
      .execute();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stored = () => db.selectFrom('sigma_rule_samples').selectAll().where('organization_id', '=', a.orgId).executeTakeFirstOrThrow();
    const tryRule = vi.spyOn(trials, 'tryRule').mockRejectedValue(new Refused(429, { error: 'no turn' }));
    expect(await trySamples(own.id, a.orgId)).toEqual({ total: 1, failing: 0 });
    expect(await stored()).toMatchObject({ last_matched: null, last_checked_at: null });
    // When trying them is what was asked, the answer says why not.
    await expect(trySamples(own.id, a.orgId, { asked: true })).rejects.toBeInstanceOf(Refused);
    // The thread gave up on them: they are not tried for ever.
    tryRule.mockRejectedValue(new Refused(503, { error: 'took too long' }));
    expect(await trySamples(own.id, a.orgId)).toEqual({ total: 1, failing: 1 });
    expect(await stored()).toMatchObject({ last_matched: null, last_error: 'took too long', last_checked_at: expect.any(Date) });
  });
});

describe('samples left behind', () => {
  const HOUR_AGO = new Date(Date.now() - 3_600_000);
  async function leave(orgId: string, count: number) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const rule = await createTestSigmaRule({ organizationId: orgId, logsource: {}, detection: { s: { 'message|contains': 'needle' }, condition: 's' } });
      await db
        .insertInto('sigma_rule_samples')
        .values({ organization_id: orgId, sigma_rule_id: rule.id, log: JSON.stringify({ message: 'a needle' }), should_match: true, created_at: HOUR_AGO } as never)
        .execute();
      ids.push(rule.id);
    }
    return ids;
  }
  const outcomes = async (orgId: string) =>
    (await db.selectFrom('sigma_rule_samples').select('last_matched').where('organization_id', '=', orgId).execute()).map((x) => x.last_matched);

  it('are tried later, and an organization without a turn does not hold up another', async () => {
    await db.deleteFrom('sigma_rule_samples').execute();
    const [a, b] = [await tenant(), await tenant()];
    await leave(a.orgId, 3);
    await leave(b.orgId, 2);
    const real = trials.tryRule;
    const asked: string[] = [];
    const spy = vi.spyOn(trials, 'tryRule').mockImplementation(((org: string, ...rest: [any, any]) => {
      asked.push(org);
      return org === a.orgId ? Promise.reject(new Refused(429, { error: 'no turn' })) : (real as any)(org, ...rest);
    }) as never);
    await tryLeftSamples();
    // Told no once, it is not asked about again in this pass.
    expect(asked.filter((org) => org === a.orgId)).toHaveLength(1);
    expect(await outcomes(a.orgId)).toEqual([null, null, null]);
    expect(await outcomes(b.orgId)).toEqual([true, true]);
    spy.mockRestore();
    await tryLeftSamples();
    expect(await outcomes(a.orgId)).toEqual([true, true, true]);
  });

  it('one just added is left to its own request, and the pass ends in time', async () => {
    await db.deleteFrom('sigma_rule_samples').execute();
    const a = await tenant();
    await leave(a.orgId, 2);
    const spy = vi.spyOn(trials, 'tryRule');
    await tryLeftSamples(0);
    await db.updateTable('sigma_rule_samples').set({ created_at: new Date() } as never).where('organization_id', '=', a.orgId).execute();
    await tryLeftSamples();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('the thread', () => {
  const task = async () => ({ organizationId: (await tenant()).orgId, yaml: PLAIN.yaml, samples: [{ log: PLAIN.samples[0].log, projectId: null }] });

  it('an error while it rests does not end the process, and the next task gets another one', async () => {
    const input = await task();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runInRuleThread('trySamples', input);
    const before = last();
    const ends = gone(before);
    before.emit('error', new Error('while it rests'));
    void before.terminate();
    await ends;
    expect((await runInRuleThread('trySamples', input))[0].matched).toBe(true);
    expect(last()).not.toBe(before);
  });

  it('a task that takes too long, or whose thread ends, is stopped with a plain answer', async () => {
    const input = await task();
    const slow = { ...input, yaml: COSTLY, samples: Array.from({ length: 20 }, () => ({ log: COSTLY_LOG, projectId: null })) };
    const lost = runInRuleThread('trySamples', slow).catch((error) => error);
    void last().terminate();
    expect(await lost).toMatchObject({ status: 503, body: { error: 'Trying the rule stopped before the end. Try it on fewer logs.' } });
    const stopped = await runInRuleThread('trySamples', slow, 300).catch((error) => error);
    expect(stopped).toBeInstanceOf(Refused);
    expect(stopped).toMatchObject({ status: 503, body: { error: 'Trying the rule took too long. Try it on fewer logs.' } });
    expect((await runInRuleThread('trySamples', input))[0].matched).toBe(true);
  });
});
