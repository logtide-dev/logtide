import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { sql } from 'kysely';
import type { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { createTestContext, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';
import { SigmaService } from '../../../modules/sigma/service.js';
import { SigmaSyncService } from '../../../modules/sigma/sync-service.js';
import { detectionPacksService } from '../../../modules/detection-packs/service.js';
import { setSigmaRuleEnabledChecked } from '../../../modules/sigma/rule-commands.js';
import { SUPPORT_VERSION } from '@logtide/sigma-engine/internals';
import { recheckRuleBatch, runSupportRecheck, sendSupportNotices } from '../../../modules/sigma/support-recheck.js';
import { listSyncEntries, listSyncRuns, syncEntriesCsv } from '../../../modules/sigma/sync-results.js';
import { noticeRuleErrors } from '../../../modules/sigma/rule-error-notices.js';
import { processSigmaDetection } from '../../../queue/jobs/sigma-detection.js';
import { processIncidentAutoGrouping } from '../../../queue/jobs/incident-autogrouping.js';

vi.mock('../../../queue/connection.js', async (orig) => ({
  ...((await orig()) as object),
  createQueue: vi.fn(() => ({ add: queueAdd })),
}));
const queueAdd = vi.hoisted(() => vi.fn().mockResolvedValue({}));

vi.mock('../../../modules/sigma/github-client.js', async (orig) => ({
  ...((await orig()) as object),
  sigmahqClient: {
    getLatestCommit: vi.fn().mockResolvedValue('commit-1'),
    fetchRule: vi.fn(async (url: string) => (url.includes('aggregate') ? AGGREGATION_YAML : PLAIN_YAML)),
  },
}));

const PLAIN_YAML = `
title: Plain rule
id: 7a000000-0000-4000-8000-000000000001
logsource:
    product: linux
detection:
    selection:
        message|contains: 'suspicious'
    condition: selection
`;

const AGGREGATION_YAML = `
title: Aggregating rule
id: 7a000000-0000-4000-8000-000000000002
logsource:
    product: linux
detection:
    selection:
        message|contains: 'suspicious'
    condition: selection | count() > 5
`;

const AGGREGATION = {
  selection: { 'message|contains': 'boom' },
  condition: 'selection | count() > 5',
};

/** Nothing the engine can run, and nothing that ran the same way before. */
const BROKEN = { selection: 'boom', condition: 'selection' };

async function ruleRow(id: string) {
  return db.selectFrom('sigma_rules').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

const logs = (message: string) => [{ id: crypto.randomUUID(), message, level: 'info', service: 'api' }];

describe('unsupported rules', () => {
  let app: FastifyInstance;
  let orgId: string;
  let projectId: string;
  let userId: string;
  let token: string;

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
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    projectId = ctx.project.id;
    userId = ctx.user.id;
    await db
      .insertInto('organization_members')
      .values({ organization_id: orgId, user_id: userId, role: 'owner' })
      .onConflict((oc) => oc.doNothing())
      .execute();
    token = (await createTestSession(userId)).token;
    queueAdd.mockClear();
  });

  it('keeps a rule with a count running, marked, and tells the admins first about what fired', async () => {
    const counting = await createTestSigmaRule({
      organizationId: orgId,
      title: 'Counting',
      logsource: { product: 'any' },
      detection: AGGREGATION,
    });
    await db.updateTable('sigma_rules').set({ last_fired_at: new Date() }).where('id', '=', counting.id).execute();

    // before and after the pass reaches it
    await processSigmaDetection({ data: { logs: logs('boom'), organizationId: orgId, projectId } });
    await runSupportRecheck({ pauseMs: 0 });
    await processSigmaDetection({ data: { logs: logs('boom'), organizationId: orgId, projectId } });

    const row = await ruleRow(counting.id);
    expect(row).toMatchObject({ enabled: true, conversion_status: 'partial', quiet_until: null, support_notice: null });
    expect(row.support_problems?.map((p) => p.code)).toEqual(['ignores_count']);
    const events = await db.selectFrom('detection_events').select('id').where('organization_id', '=', orgId).execute();
    expect(events).toHaveLength(2);
    const [notice] = await db.selectFrom('notifications').selectAll().where('organization_id', '=', orgId).execute();
    expect(notice.message).toContain('fired in the last 30 days');
    expect(notice.metadata).toMatchObject({ link: '/dashboard/security/rules', ignoresCount: [counting.id] });

    // switching it off and on again stays possible, editing it into a new count does not
    await setSigmaRuleEnabledChecked(counting.id, orgId, false);
    await expect(setSigmaRuleEnabledChecked(counting.id, orgId, true)).resolves.toMatchObject({ enabled: true });
  });

  it('checks again rules that are off for something the engine now does, and leaves running ones alone', async () => {
    const refused = [{ code: 'unsupported_modifier', message: 'The |fieldref modifier is not supported yet', path: 'detection.selection' }];
    const unsafe = [{ code: 'unsafe_regex', message: 'The regular expression can take too long to run and is not allowed', path: 'detection.selection' }];
    const store = async (title: string, selection: Record<string, unknown>, problems: unknown, off: boolean) => {
      const { id } = await createTestSigmaRule({ organizationId: orgId, title, detection: { selection, condition: 'selection' } });
      await db
        .updateTable('sigma_rules')
        .set({
          support_version: SUPPORT_VERSION,
          support_problems: problems ? JSON.stringify(problems) : null,
          conversion_status: problems ? 'failed' : 'success',
          ...(off ? { enabled: false } : {}),
        } as never)
        .where('id', '=', id)
        .execute();
      return id;
    };
    const reference = await store('reference', { 'service|fieldref': 'metadata.host' }, refused, true);
    const bounded = await store('bounded', { 'message|re': '(\\d{1,3},){2}' }, unsafe, true);
    const endless = await store('endless', { 'message|re': '(a+)+$' }, unsafe, true);
    const running = await store('running', { message: [{ x: 1 }, 'a'] as never }, null, false);
    const before = await ruleRow(running);

    await runSupportRecheck({ pauseMs: 0 });

    for (const id of [reference, bounded]) {
      expect(await ruleRow(id)).toMatchObject({ enabled: false, support_problems: null, conversion_status: 'success', quiet_until: null });
      await expect(setSigmaRuleEnabledChecked(id, orgId, true)).resolves.toMatchObject({ enabled: true });
    }
    expect((await ruleRow(endless)).support_problems?.map((p) => p.code)).toEqual(['unsafe_regex']);
    expect(await ruleRow(running)).toEqual(before);
    expect(await db.selectFrom('notifications').select('id').where('organization_id', '=', orgId).execute()).toEqual([]);
  });

  it('is not blocked by a stored detection that is not a map', async () => {
    const good = await createTestSigmaRule({ organizationId: orgId, title: 'good', detection: AGGREGATION });
    for (const json of ['[{"a":"b"}]', '"abc"', '5']) {
      const bad = await createTestSigmaRule({ organizationId: orgId, title: `bad ${json}` });
      await sql`update sigma_rules set detection = ${json}::jsonb where id = ${bad.id}`.execute(db);
    }
    await expect(recheckRuleBatch(100)).resolves.toBe(4);
    expect((await ruleRow(good.id)).support_version).not.toBeNull();
  });

  it('keeps a rule quiet when a synchronization wakes it before the pass', async () => {
    const rule = await createTestSigmaRule({ organizationId: orgId, title: 'Plain rule', logsource: { product: 'any' } });
    await db
      .updateTable('sigma_rules')
      .set({ conversion_status: 'failed', sigmahq_path: 'rules/linux/plain.yml', sigmahq_commit: 'old' })
      .where('id', '=', rule.id)
      .execute();
    await new SigmaSyncService().syncFromSigmaHQ({
      organizationId: orgId,
      selection: { rules: ['rules/linux/plain.yml'] },
      autoCreateAlerts: false,
    });
    const row = await ruleRow(rule.id);
    expect(row.conversion_status).toBe('success');
    expect(row.quiet_until).not.toBeNull();
  });

  it('saves an imported unsupported rule off, with the reason, and never enables it', async () => {
    const result = await new SigmaService().importSigmaRule({ yaml: AGGREGATION_YAML, organizationId: orgId });
    const id = result.sigmaRule.id;
    const row = await ruleRow(id);
    expect(row.enabled).toBe(false);
    expect(row.conversion_status).toBe('failed');
    expect(row.support_problems?.[0].code).toBe('aggregation');
    expect(row.conversion_notes).toContain('Not supported');

    await expect(setSigmaRuleEnabledChecked(id, orgId, true)).rejects.toThrow(/not supported/);

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/sigma/rules/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: { organizationId: orgId, enabled: true },
    });
    expect(patch.statusCode).toBe(409);
    expect(patch.json().problems[0].code).toBe('aggregation');

    const bulk = await app.inject({
      method: 'POST',
      url: '/api/v1/sigma/rules/bulk',
      headers: { authorization: `Bearer ${token}` },
      payload: { organizationId: orgId, ids: [id], action: 'enable' },
    });
    expect(bulk.json()).toEqual({ affected: 0, unsupported: [id] });
    expect((await ruleRow(id)).enabled).toBe(false);

    const list = await app.inject({
      method: 'GET',
      url: `/api/v1/sigma/rules?organizationId=${orgId}&supported=false`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(list.json().rules).toHaveLength(1);
    expect(list.json().rules[0]).toMatchObject({ supported: false, enabled: false });
  });

  it('records synchronization results and keeps unsupported rules off', async () => {
    const service = new SigmaSyncService();
    const result = await service.syncFromSigmaHQ({
      organizationId: orgId,
      selection: { rules: ['rules/linux/plain.yml', 'rules/linux/aggregate.yml'] },
      autoCreateAlerts: true,
    });
    expect(result).toMatchObject({ imported: 2, unsupported: 1 });

    const rules = await db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', orgId).orderBy('title').execute();
    expect(rules.map((r) => [r.title, r.state, r.alert_rule_id !== null])).toEqual([
      ['Aggregating rule', 'off', false],
      ['Plain rule', 'test', true],
    ]);

    const [run] = await listSyncRuns(orgId);
    expect(run).toMatchObject({ imported: 2, unsupported: 1, success: true });
    const unsupported = await listSyncEntries({ organizationId: orgId, runId: run.id, status: 'unsupported', limit: 10, offset: 0 });
    expect(unsupported.total).toBe(1);
    expect(unsupported.entries[0]).toMatchObject({ title: 'Aggregating rule', sigmaRuleId: rules[0].id });
    const csv = await syncEntriesCsv({ organizationId: orgId, runId: run.id, search: 'aggregat' });
    expect(csv.split('\r\n')[0]).toBe('status,rule,title,message');
    expect(csv).toContain('"Aggregating rule"');

    const other = await createTestContext();
    expect(await listSyncRuns(other.organization.id)).toEqual([]);
    const foreign = await listSyncEntries({ organizationId: other.organization.id, runId: run.id, limit: 10, offset: 0 });
    expect(foreign.total).toBe(0);
  });

  it('switches off unsupported rules and quiets changed ones, once, in batches', async () => {
    const broken = await createTestSigmaRule({ organizationId: orgId, title: 'Broken', detection: BROKEN });
    const changed = await createTestSigmaRule({
      organizationId: orgId,
      title: 'Changed',
      detection: { selection: [{ 'message|contains': 'boom' }], condition: 'selection' },
    });
    const same = await createTestSigmaRule({ organizationId: orgId, title: 'Same' });
    const off = await createTestSigmaRule({ organizationId: orgId, title: 'Disabled earlier', detection: BROKEN });
    // the factory always creates enabled rules
    await db.updateTable('sigma_rules').set({ enabled: false }).where('id', '=', off.id).execute();

    expect(await recheckRuleBatch(2)).toBe(2);
    // nothing is announced while rules are left to check
    expect(await sendSupportNotices()).toBe(0);
    await runSupportRecheck({ batchSize: 2, pauseMs: 0 });
    expect((await runSupportRecheck({ batchSize: 2, pauseMs: 0 })).checked).toBe(0);

    expect((await ruleRow(broken.id)).enabled).toBe(false);
    expect(await ruleRow(changed.id)).toMatchObject({ enabled: true, conversion_status: 'success', support_notice: null });
    expect(new Date((await ruleRow(changed.id)).quiet_until!).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
    expect(await ruleRow(same.id)).toMatchObject({ enabled: true, quiet_until: null });
    expect((await ruleRow(off.id)).support_problems).not.toBeNull();

    const notices = await db.selectFrom('notifications').selectAll().where('organization_id', '=', orgId).execute();
    expect(notices).toHaveLength(1);
    expect(notices[0].user_id).toBe(userId);
    expect(notices[0].message).toContain('Broken');
    expect(notices[0].message).toContain('Changed');
    expect(notices[0].message).not.toContain('Disabled earlier');
  });

  it('records detections of a quiet rule without notifying or grouping them', async () => {
    const rule = await createTestSigmaRule({
      organizationId: orgId,
      projectId,
      level: 'critical',
      logsource: { product: 'any' },
      detection: { selection: [{ 'message|contains': 'boom' }], condition: 'selection' },
      emailRecipients: ['sec@example.com'],
    });

    // before the upgrade pass has reached the rule, and after it
    for (let i = 0; i < 2; i++) {
      await processSigmaDetection({ data: { logs: logs('boom'), organizationId: orgId, projectId } });
      await processSigmaDetection({ data: { logs: logs('boom'), organizationId: orgId, projectId } });
      await runSupportRecheck({ pauseMs: 0 });
    }
    const events = await db.selectFrom('detection_events').selectAll().where('organization_id', '=', orgId).execute();
    expect(events).toHaveLength(4);
    expect(events.every((e) => e.grouping_state === 'apart' && e.grouping_key === null)).toBe(true);
    // the upgrade notice queues its own email; no alert goes out for the detections
    expect(queueAdd.mock.calls.filter(([name]) => name === 'send-notification')).toEqual([]);

    await processIncidentAutoGrouping({});
    const incidents = await db.selectFrom('incidents').select('id').where('organization_id', '=', orgId).execute();
    expect(incidents).toEqual([]);
    expect((await ruleRow(rule.id)).last_fired_at).not.toBeNull();
  });

  it('counts on the rule an error met while evaluating it', async () => {
    const rule = await createTestSigmaRule({
      organizationId: orgId,
      logsource: { product: 'any' },
      detection: { selection: { 'message|contains': 'boom' }, condition: 'selection and (' },
    });
    await processSigmaDetection({
      data: { logs: [...logs('boom'), ...logs('boom')], organizationId: orgId, projectId },
    });
    const row = await ruleRow(rule.id);
    expect(Number(row.eval_error_count)).toBe(2);
    expect(row.eval_error_message).toContain('condition');
    expect(row.eval_error_at).not.toBeNull();

    // the admins hear of it once a day, however many batches go wrong
    await processSigmaDetection({ data: { logs: logs('boom'), organizationId: orgId, projectId } });
    const notices = await db.selectFrom('notifications').selectAll().where('organization_id', '=', orgId).execute();
    expect(notices).toHaveLength(1);
    expect(notices[0].user_id).toBe(userId);
    expect(notices[0].message).toContain('could not be evaluated on 2 logs');
    expect(notices[0].metadata).toMatchObject({ ruleId: rule.id, link: `/dashboard/security/rules/${rule.id}` });
    const other = await createTestContext();
    expect(await db.selectFrom('notifications').select('id').where('organization_id', '=', other.organization.id).execute()).toEqual([]);
  });

  it('says since when a rule is still being held back', async () => {
    const rule = await createTestSigmaRule({ organizationId: orgId, projectId, title: 'Heavy' });
    await noticeRuleErrors(orgId, rule.id, 3, 'Not run.', new Date('2026-12-20T10:30:00Z'));
    const { message } = await db.selectFrom('notifications').select('message').where('organization_id', '=', orgId).executeTakeFirstOrThrow();
    expect(message).toBe(
      '"Heavy" is still being held back, since 2026-12-20 10:30 UTC. It was not evaluated on 3 logs just now. ' +
        'It may have missed detections there. Not run.'
    );
  });

  it('keeps every detection pack rule on and lowers the noisy ones', async () => {
    await detectionPacksService.enablePack(orgId, 'auth-security');
    const rules = await db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', orgId).execute();
    expect(rules.every((r) => r.enabled && r.support_problems === null && r.support_version !== null)).toBe(true);

    // as an earlier version left them
    await db
      .updateTable('sigma_rules')
      .set({ level: 'high', support_version: null })
      .where('organization_id', '=', orgId)
      .execute();
    await runSupportRecheck({ pauseMs: 0 });
    const after = await db.selectFrom('sigma_rules').selectAll().where('organization_id', '=', orgId).execute();
    const level = (suffix: string) => after.find((r) => r.sigma_id?.endsWith(suffix))?.level;
    expect(level('privilege-escalation')).toBe('medium');
    expect(level('suspicious-user-agent')).toBe('high');
    expect(after.every((r) => r.enabled && r.quiet_until === null)).toBe(true);
    const notices = await db.selectFrom('notifications').select('id').where('organization_id', '=', orgId).execute();
    expect(notices).toEqual([]);
  });
});
