import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { createTestContext, createTestSigmaRule, createTestUser } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';
import { runSupportRecheck, sendSupportNotices } from '../../../modules/sigma/support-recheck.js';
import { SigmaSyncService } from '../../../modules/sigma/sync-service.js';
import { detectionPacksService } from '../../../modules/detection-packs/service.js';
import { duplicateAsCustom } from '../../../modules/sigma/override-service.js';
import { getEmailStatus, resetEmailStatusThrottle } from '../../../lib/email-status.js';
import { computeProjectReadiness, readinessForProject } from '../../../modules/sigma/logsource/readiness.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import {
  processSigmaNoticeEmail,
  SIGMA_NOTICE_QUEUE,
  SIGMA_NOTICE_RETRY_MS,
  type SigmaNoticeEmailData,
} from '../../../queue/jobs/sigma-notice-email.js';

const queueAdd = vi.hoisted(() => vi.fn());
const createQueueMock = vi.hoisted(() => vi.fn());
const sendMail = vi.hoisted(() => vi.fn());
const upstream = vi.hoisted(() => ({ commit: 'c2', yaml: '' }));

vi.mock('../../../queue/connection.js', async (orig) => ({
  ...((await orig()) as object),
  createQueue: createQueueMock,
}));
vi.mock('nodemailer', () => ({ default: { createTransport: vi.fn(() => ({ sendMail })) } }));
vi.mock('../../../config/index.js', async (orig) => ({
  ...((await orig()) as object),
  isSmtpConfigured: () => true,
}));
vi.mock('../../../modules/sigma/github-client.js', async (orig) => ({
  ...((await orig()) as object),
  sigmahqClient: {
    getLatestCommit: vi.fn(async () => upstream.commit),
    fetchRule: vi.fn(async () => upstream.yaml),
  },
}));

const BROKEN = { selection: 'boom', condition: 'selection' };
const COUNT = { selection: { 'message|contains': 'boom' }, condition: 'selection | count() > 5' };
const LISTED = { selection: [{ 'message|contains': 'boom' }], condition: 'selection' };
const countYaml = (title: string) => `title: ${title}
logsource:
    product: linux
detection:
    selection:
        message|contains: 'boom'
    condition: selection | count() > 5
`;

const ruleRow = (id: string) =>
  db.selectFrom('sigma_rules').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const noticesOf = (organizationId: string) =>
  db.selectFrom('notifications').selectAll().where('organization_id', '=', organizationId).execute();
const emailsQueued = () =>
  queueAdd.mock.calls
    .filter(([queue]) => queue === SIGMA_NOTICE_QUEUE)
    .map(([, , data, options]) => ({ data: data as SigmaNoticeEmailData, options }));

async function organization() {
  const ctx = await createTestContext();
  await db
    .insertInto('organization_members')
    .values({ organization_id: ctx.organization.id, user_id: ctx.user.id, role: 'owner' })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return { ...ctx, orgId: ctx.organization.id, projectId: ctx.project.id };
}

describe('the upgrade pass', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await db.deleteFrom('sigma_rules').execute();
    await db.deleteFrom('notifications').execute();
    queueAdd.mockReset().mockResolvedValue({});
    createQueueMock.mockReset().mockImplementation((queue: string) => ({
      add: (name: string, data: unknown, options?: unknown) => queueAdd(queue, name, data, options),
    }));
    sendMail.mockReset().mockResolvedValue({});
  });

  it('gets through with several workers and a stop half way, telling each admin once', async () => {
    const orgs: string[] = [];
    for (let o = 0; o < 3; o++) {
      const org = await organization();
      orgs.push(org.orgId);
      const admin = await createTestUser({ email: `adm-${o}-${crypto.randomUUID()}@example.com` });
      const member = await createTestUser({ email: `mem-${o}-${crypto.randomUUID()}@example.com` });
      await db
        .insertInto('organization_members')
        .values([
          { organization_id: org.orgId, user_id: admin.id, role: 'admin' },
          { organization_id: org.orgId, user_id: member.id, role: 'member' },
        ])
        .execute();
      for (let i = 0; i < 60; i++) {
        await createTestSigmaRule({
          organizationId: org.orgId,
          title: `o${o} r${i}`,
          detection: i % 3 === 0 ? BROKEN : i % 3 === 1 ? LISTED : undefined,
        });
      }
    }

    let batches = 0;
    await runSupportRecheck({ batchSize: 7, pauseMs: 0, shouldStop: () => ++batches > 3 });
    expect(await db.selectFrom('notifications').select('id').execute()).toEqual([]);

    await Promise.all(Array.from({ length: 5 }, () => runSupportRecheck({ batchSize: 7, pauseMs: 0 })));
    await Promise.all(Array.from({ length: 5 }, () => sendSupportNotices()));
    await runSupportRecheck({ batchSize: 7, pauseMs: 0 });

    for (const orgId of orgs) {
      const notes = await noticesOf(orgId);
      expect(notes).toHaveLength(2);
      expect(new Set(notes.map((n) => n.user_id)).size).toBe(2);
      const rules = await db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', orgId).execute();
      expect(rules.filter((r) => !r.enabled)).toHaveLength(20);
      expect(rules.filter((r) => r.quiet_until)).toHaveLength(20);
      expect(rules.filter((r) => r.support_version === null || r.support_notice !== null)).toEqual([]);
    }
    expect(emailsQueued()).toHaveLength(6);
  });

  it('reads a very deep log through ingestion without losing the others', async () => {
    const org = await organization();
    await createTestSigmaRule({
      organizationId: org.orgId,
      title: 'boom',
      logsource: { product: 'any' },
      detection: { selection: { 'message|contains': 'boom' }, condition: 'selection' },
    });
    const events = () =>
      db.selectFrom('detection_events').select('id').where('organization_id', '=', org.orgId).execute();

    let deep: unknown = 1;
    for (let i = 0; i < 6000; i++) deep = { a: deep };
    const attack = { id: crypto.randomUUID(), message: 'boom', level: 'info', service: 's' };
    await processSigmaDetection({
      data: {
        logs: [attack, { ...attack, id: crypto.randomUUID(), message: 'x', metadata: deep }],
        organizationId: org.orgId,
        projectId: org.projectId,
      },
    });
    expect(await events()).toHaveLength(1);

    const time = new Date().toISOString();
    const body = `{"logs":[{"time":"${time}","service":"s","level":"info","message":"boom again"},{"time":"${time}","service":"s","level":"info","message":"m","metadata":${'{"a":'.repeat(6000)}1${'}'.repeat(6000)}}]}`;
    queueAdd.mockClear();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: { 'x-api-key': org.apiKey.plainKey, 'content-type': 'application/json' },
      payload: body,
    });
    expect(response.statusCode).toBeLessThan(500);
    // ingestion hands the batch to detection without making the sender wait
    const jobs = () => queueAdd.mock.calls.filter(([queue]) => queue === 'sigma-detection');
    await vi.waitFor(() => expect(jobs()).toHaveLength(1), { timeout: 10_000 });
    await processSigmaDetection({ data: jobs()[0][2] });
    expect(await events()).toHaveLength(2);
  }, 60_000);

  it('emails each admin once, and tries a failed email again later', async () => {
    const org = await organization();
    await createTestSigmaRule({ organizationId: org.orgId, title: 'Broken', detection: BROKEN });
    await runSupportRecheck({ pauseMs: 0 });

    const [queued, ...more] = emailsQueued();
    expect(more).toEqual([]);
    expect(queued.data).toMatchObject({ organizationId: org.orgId, userId: org.user.id });
    expect(queued.data.text).toContain('Broken');
    expect(queued.data.text).toContain('/dashboard/security/rules');

    sendMail.mockRejectedValueOnce(new Error('smtp down'));
    queueAdd.mockClear();
    resetEmailStatusThrottle();
    await processSigmaNoticeEmail({ data: queued.data });
    // The failure shows in System health like any other email's.
    await expect.poll(async () => (await getEmailStatus()).lastError).toBe('smtp down');
    const [retry] = emailsQueued();
    expect(retry.data.attempt).toBe(1);
    expect(retry.options).toEqual({ delay: SIGMA_NOTICE_RETRY_MS[0] });

    queueAdd.mockClear();
    await processSigmaNoticeEmail({ data: retry.data });
    expect(sendMail).toHaveBeenLastCalledWith(expect.objectContaining({ to: org.user.email }));
    expect(emailsQueued()).toEqual([]);

    // gives up after the last wait
    sendMail.mockRejectedValue(new Error('smtp down'));
    await processSigmaNoticeEmail({ data: { ...queued.data, attempt: SIGMA_NOTICE_RETRY_MS.length } });
    expect(emailsQueued()).toEqual([]);

    // someone who is not an admin of the organization gets nothing
    sendMail.mockClear();
    const stranger = await createTestUser({ email: `x-${crypto.randomUUID()}@example.com` });
    await processSigmaNoticeEmail({ data: { ...queued.data, userId: stranger.id } });
    // nor does an admin whose account was disabled
    await db.updateTable('users').set({ disabled: true }).where('id', '=', org.user.id).execute();
    await processSigmaNoticeEmail({ data: queued.data });
    expect(sendMail).not.toHaveBeenCalled();
    await db.updateTable('users').set({ disabled: false }).where('id', '=', org.user.id).execute();

    // a later notice is in-app only
    queueAdd.mockClear();
    await createTestSigmaRule({ organizationId: org.orgId, title: 'Broken too', detection: BROKEN });
    await runSupportRecheck({ pauseMs: 0 });
    expect(await noticesOf(org.orgId)).toHaveLength(2);
    expect(emailsQueued()).toEqual([]);
  });

  it('lists a custom rule that may alert less, and keeps an unknown modifier firing', async () => {
    const org = await organization();
    const filtered = await createTestSigmaRule({
      organizationId: org.orgId,
      title: 'Filtered',
      logsource: { product: 'any' },
      detection: { sel: { a: 'x' }, filter: { groups: 'admins' }, condition: 'sel and not filter' },
    });
    const typo = await createTestSigmaRule({
      organizationId: org.orgId,
      title: 'Typo',
      logsource: { product: 'any' },
      detection: { sel: { 'message|equals': 'boom' }, condition: 'sel' },
    });
    await runSupportRecheck({ pauseMs: 0 });

    expect(await ruleRow(typo.id)).toMatchObject({ enabled: true, conversion_status: 'success', quiet_until: null });
    expect((await ruleRow(typo.id)).detection).toEqual({ sel: { message: 'boom' }, condition: 'sel' });
    expect((await ruleRow(filtered.id)).quiet_until).toBeNull();
    const [notice] = await noticesOf(org.orgId);
    expect(notice.message).toContain('May alert less');
    expect(notice.message).toContain('Filtered (condition: sel and not filter)');
    expect(notice.message).not.toContain('Typo');
    expect(notice.metadata).toMatchObject({ mayAlertLess: [filtered.id] });
  });

  it('translates an edited pack rule when its pack is enabled again', async () => {
    const org = await organization();
    await detectionPacksService.enablePack(org.orgId, 'auth-security');
    await detectionPacksService.disablePack(org.orgId, 'auth-security');
    const [rule] = await db
      .selectFrom('sigma_rules')
      .selectAll()
      .where('organization_id', '=', org.orgId)
      .orderBy('title')
      .limit(1)
      .execute();
    const edited = { sel: { 'message|re': 'EVIL' }, condition: 'sel' };
    await db
      .updateTable('sigma_rules')
      .set({ detection: edited, raw_yaml: 'title: edited\n', support_version: null })
      .where('id', '=', rule.id)
      .execute();

    await detectionPacksService.enablePack(org.orgId, 'auth-security');
    const after = await ruleRow(rule.id);
    expect(after.enabled).toBe(true);
    expect(after.detection).toEqual({ sel: { 'message|re|i': 'EVIL' }, condition: 'sel' });
    expect(after.raw_yaml).toContain('message|re|i');
  });

  it('copies an old rule as the upgrade would leave it, and never copies an ignored count', async () => {
    const org = await organization();
    const path = await createTestSigmaRule({
      organizationId: org.orgId,
      title: 'Path',
      detection: { sel: { Image: 'C:\\Users\\*' }, condition: 'sel' },
    });
    const counting = await createTestSigmaRule({ organizationId: org.orgId, title: 'Count', detection: COUNT });

    const copy = await ruleRow(await duplicateAsCustom(path.id, org.orgId));
    expect(copy.detection).toEqual({ sel: { Image: 'C:\\Users\\\\*' }, condition: 'sel' });
    expect(copy.support_problems).toBeNull();

    const refused = await ruleRow(await duplicateAsCustom(counting.id, org.orgId));
    expect(refused.enabled).toBe(false);
    expect(refused.conversion_status).toBe('failed');
    expect(refused.support_problems?.map((p) => p.code)).toEqual(['aggregation']);
  });

  it('refuses an edit that would leave a count behind, and accepts one that removes it', async () => {
    const org = await organization();
    const session = await createTestSession(org.user.id);
    const rule = await createTestSigmaRule({ organizationId: org.orgId, title: 'Count', detection: COUNT });
    await runSupportRecheck({ pauseMs: 0 });

    const patch = (yaml: string) =>
      app.inject({
        method: 'PATCH',
        url: `/api/v1/sigma/rules/${rule.id}`,
        headers: { authorization: `Bearer ${session.token}` },
        payload: { organizationId: org.orgId, yaml },
      });
    const refused = await patch(countYaml('Renamed'));
    expect(refused.statusCode).toBe(409);
    expect(refused.json().problems[0].code).toBe('aggregation');
    expect(await ruleRow(rule.id)).toMatchObject({ title: 'Count', enabled: true, conversion_status: 'partial' });

    const accepted = await patch(countYaml('Fixed').replace(' | count() > 5', ''));
    expect(accepted.statusCode).toBe(200);
    expect(await ruleRow(rule.id)).toMatchObject({ title: 'Fixed', conversion_status: 'success', support_problems: null });
  });

  it('does not call a rule kept running "not supported" for a project', async () => {
    const org = await organization();
    const counting = await createTestSigmaRule({ organizationId: org.orgId, title: 'Count', detection: COUNT });
    const broken = await createTestSigmaRule({ organizationId: org.orgId, title: 'Broken', detection: BROKEN });
    for (let pass = 0; pass < 2; pass++) {
      await computeProjectReadiness(org.orgId, org.projectId);
      const states = new Map((await readinessForProject(org.orgId, org.projectId)).map((r) => [r.ruleId, r.state]));
      expect(states.get(counting.id)).not.toBe('not_supported');
      expect(states.get(broken.id)).toBe('not_supported');
      await runSupportRecheck({ pauseMs: 0 });
    }
  });

  it('keeps a synced rule with a count running through synchronizations', async () => {
    const org = await organization();
    const rule = await createTestSigmaRule({ organizationId: org.orgId, title: 'Synced', detection: COUNT });
    await db
      .updateTable('sigma_rules')
      .set({ sigmahq_path: 'rules/linux/counted.yml', sigmahq_commit: 'c1' })
      .where('id', '=', rule.id)
      .execute();
    const sync = () =>
      new SigmaSyncService().syncFromSigmaHQ({
        organizationId: org.orgId,
        selection: { rules: ['rules/linux/counted.yml'] },
        autoCreateAlerts: false,
      });

    for (const commit of ['c2', 'c3']) {
      upstream.commit = commit;
      upstream.yaml = countYaml(`Synced ${commit}`);
      await sync();
      const row = await ruleRow(rule.id);
      expect(row).toMatchObject({ title: `Synced ${commit}`, enabled: true, conversion_status: 'partial' });
      expect(row.support_problems?.map((p) => p.code)).toEqual(['ignores_count']);
    }
    await runSupportRecheck({ pauseMs: 0 });
    const [notice] = await noticesOf(org.orgId);
    expect(notice.message).toContain('ignore their count');
  });
});
