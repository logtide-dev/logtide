import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { parseWebhookEvent, type NotificationChannelType } from '@logtide/shared';
import { db } from '../../../database/index.js';
import type { AlertChecksNotificationData } from '../../../modules/alerts/types.js';
import { webhookDispatcher } from '../../../modules/webhooks/index.js';
import { describeEvent } from '../../../modules/webhooks/formatters/event-view.js';
import { checksCopy, processAlertChecks } from '../../../queue/jobs/alert-checks.js';
import { alertNotificationJobKey } from '../../../queue/jobs/alert-evaluation.js';
import { createTestAlertRule, createTestContext } from '../../helpers/factories.js';

const AT = new Date().toISOString();
const minutesAgo = (n: number) => new Date(Date.parse(AT) - n * 60_000).toISOString();
const SINCE = '2026-12-20T11:40:00.000Z';

type CheckedRule = AlertChecksNotificationData['rules'][number];
const checked = (id: string, name: string, o: Partial<CheckedRule> = {}): CheckedRule => ({
  id,
  name,
  project_id: null,
  alert_type: 'threshold',
  firing: false,
  since: SINCE,
  error: 'The query took too long.',
  ...o,
});

const enqueue = vi.fn();
const sendMail = vi.fn();

beforeEach(() => {
  enqueue.mockReset().mockResolvedValue({ deliveryId: 'd' });
  sendMail.mockReset().mockResolvedValue(undefined);
  vi.spyOn(webhookDispatcher, 'enqueue').mockImplementation(enqueue as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function channel(organizationId: string, type: NotificationChannelType, config: Record<string, unknown>, ruleIds: string[]): Promise<string> {
  const row = await db
    .insertInto('notification_channels')
    .values({ organization_id: organizationId, name: `${type} ${randomUUID()}`, type, config: config as never, enabled: true })
    .returning('id')
    .executeTakeFirstOrThrow();
  for (const alert_rule_id of ruleIds) {
    await db.insertInto('alert_rule_channels').values({ alert_rule_id, channel_id: row.id }).execute();
  }
  return row.id;
}

async function scene() {
  const { organization, project, user } = await createTestContext();
  const [a, b] = await Promise.all(
    ['Rule a', 'Rule b'].map((name) => createTestAlertRule({ organizationId: organization.id, projectId: project.id, name }))
  );
  const data = (kind: AlertChecksNotificationData['kind'], still_failing: number): AlertChecksNotificationData => ({
    kind,
    rule_id: a.id,
    rule_name: a.name,
    organization_id: organization.id,
    at: AT,
    offered_at: AT,
    still_failing,
    rules: [checked(a.id, 'Rule a'), checked(b.id, 'Rule b', { firing: true })],
  });
  return { organization, user, a, b, data };
}

describe('telling the receivers of alerts about failing rules', () => {
  it('sends one message per destination, with the rules that go there', async () => {
    const { organization, user, a, b, data } = await scene();
    await channel(organization.id, 'email', { recipients: ['both@example.com'] }, [a.id, b.id]);
    await channel(organization.id, 'webhook', { url: 'https://example.com/hook' }, [b.id]);
    await channel(organization.id, 'pagerduty', { routingKey: 'k'.repeat(32) }, [a.id, b.id]);

    await processAlertChecks(data('checks_failing', 2), sendMail);

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail).toMatchObject({ to: ['both@example.com'], subject: '[Alert] 2 alert rules cannot be checked' });
    expect(mail.text).toContain('- Rule a: The query took too long.');

    const sent = enqueue.mock.calls.map(([job]) => job);
    const hook = sent.find((job) => job.url === 'https://example.com/hook');
    expect(() => parseWebhookEvent(hook.payload)).not.toThrow();
    expect(hook.payload.data).toMatchObject({ event: 'alert.checks_failing', rules: [{ alert_rule_id: b.id }] });
    expect(describeEvent(hook.payload)?.title).toBe('Alert rule cannot be checked: Rule b');

    const pages = sent.filter((job) => job.url !== 'https://example.com/hook');
    expect(pages).toHaveLength(1);
    expect(pages[0].payload).toMatchObject({ event_action: 'trigger', dedup_key: `alert-checks:${organization.id}` });

    const inApp = await db.selectFrom('notifications').selectAll().where('user_id', '=', user.id).execute();
    expect(inApp).toHaveLength(1);
    expect(inApp[0]).toMatchObject({ type: 'alert', title: '2 alert rules cannot be checked', organization_id: organization.id });
    expect(inApp[0].metadata).toMatchObject({ link: '/dashboard/alerts' });
  });

  it('does not name outside the rule a TLP:RED incident comes from', async () => {
    const { organization, a, b, data } = await scene();
    await db.insertInto('incidents')
      .values({ organization_id: organization.id, title: 'x', severity: 'high', status: 'resolved', source: 'alert', alert_rule_id: b.id, tlp: 'RED' })
      .execute();
    await channel(organization.id, 'email', { recipients: ['both@example.com'] }, [a.id, b.id]);
    await channel(organization.id, 'webhook', { url: 'https://example.com/hook' }, [b.id]);
    await channel(organization.id, 'pagerduty', { routingKey: 'k'.repeat(32) }, [a.id, b.id]);
    await channel(organization.id, 'ntfy', { serverUrl: 'https://ntfy.example.com', topic: 't' }, [a.id, b.id]);

    for (const kind of ['checks_failing', 'checks_recovered'] as const) {
      await processAlertChecks(data(kind, 0), sendMail);
      const out = JSON.stringify([enqueue.mock.calls, sendMail.mock.calls]);
      expect(enqueue.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(out).not.toContain('Rule b');
      expect(out).not.toMatch(/firing/i);
      // The other rule, and that one more has the problem, are still told.
      expect(out).toContain('Rule a');
      expect(out).toContain('2 alert rules');
      expect(out).toContain('[name withheld]');
      enqueue.mockClear();
      sendMail.mockClear();
    }
    const inApp = await db.selectFrom('notifications').select('message').where('organization_id', '=', organization.id).execute();
    expect(inApp.some((n) => n.message?.includes('Rule b'))).toBe(true);
  });

  it('keeps the PagerDuty incident open until no rule fails', async () => {
    const { organization, a, b, data } = await scene();
    await channel(organization.id, 'pagerduty', { routingKey: 'k'.repeat(32) }, [a.id, b.id]);
    await processAlertChecks(data('checks_recovered', 1), sendMail);
    expect(enqueue).not.toHaveBeenCalled();
    await processAlertChecks(data('checks_recovered', 0), sendMail);
    expect(enqueue.mock.calls.map(([job]) => job.payload.event_action)).toEqual(['resolve']);
  });

  it('closes the incident also on the channel of a rule that recovered or went away earlier', async () => {
    const { organization, a, b, data } = await scene();
    await channel(organization.id, 'pagerduty', { routingKey: 'a'.repeat(32) }, [a.id]);
    await channel(organization.id, 'pagerduty', { routingKey: 'b'.repeat(32) }, [b.id]);
    await processAlertChecks({ ...data('checks_recovered', 0), rules: [checked(b.id, 'Rule b')] }, sendMail);
    expect(enqueue.mock.calls.map(([job]) => job.payload.routing_key).sort()).toEqual(['a'.repeat(32), 'b'.repeat(32)]);
  });

  it('a rule that was turned off closes the incident and writes to nobody', async () => {
    const { organization, user, a, b, data } = await scene();
    await channel(organization.id, 'email', { recipients: ['both@example.com'] }, [a.id]);
    await channel(organization.id, 'pagerduty', { routingKey: 'k'.repeat(32) }, [a.id, b.id]);
    await processAlertChecks(data('checks_stopped', 0), sendMail);
    expect(enqueue.mock.calls.map(([job]) => job.payload.event_action)).toEqual(['resolve']);
    expect(sendMail).not.toHaveBeenCalled();
    expect(await db.selectFrom('notifications').selectAll().where('user_id', '=', user.id).execute()).toEqual([]);
  });

  it('never uses the channels of another organization', async () => {
    const mine = await scene();
    const other = await scene();
    await channel(other.organization.id, 'webhook', { url: 'https://example.com/other' }, [other.a.id]);
    await channel(other.organization.id, 'pagerduty', { routingKey: 'k'.repeat(32) }, [other.a.id]);
    // A job that names a rule of somebody else finds none of its channels.
    await processAlertChecks({ ...mine.data('checks_failing', 1), rules: [checked(other.a.id, 'Rule a')] }, sendMail);
    await processAlertChecks(mine.data('checks_recovered', 0), sendMail);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('opens and closes a Jira Service Management alert as it does on PagerDuty', async () => {
    const { organization, a, b, data } = await scene();
    const jsm = await channel(organization.id, 'jsm', {}, [a.id]);
    await channel(organization.id, 'pagerduty', { routingKey: 'b'.repeat(32) }, [b.id]);
    await processAlertChecks(data('checks_failing', 2), sendMail);
    const opened = enqueue.mock.calls.map(([job]) => job).find((job) => job.channelId === jsm);
    expect(opened.render).toMatchObject({
      kind: 'jsm',
      message: { title: 'Alert rule cannot be checked: Rule a', action: 'trigger', dedupKey: `alert-checks:${organization.id}`, severity: 'low' },
    });
    expect(opened.render.message.body).toContain('The query took too long.');

    // Rule a, the only one of that channel, was turned off earlier: rule b is the last to recover.
    enqueue.mockClear();
    await processAlertChecks({ ...data('checks_recovered', 0), rules: [checked(b.id, 'Rule b')] }, sendMail);
    const jobs = enqueue.mock.calls.map(([job]) => job);
    expect(jobs).toHaveLength(2);
    expect(jobs.find((job) => job.channelId === jsm).render.message).toMatchObject({ action: 'resolve', dedupKey: `alert-checks:${organization.id}` });
    expect(jobs.find((job) => job.channelId !== jsm).payload).toMatchObject({ event_action: 'resolve' });
  });

  it.each(['telegram', 'pushover', 'ntfy'] as const)('writes to %s, one message with its rules', async (type) => {
    const { organization, a, b, data } = await scene();
    const both = await channel(organization.id, type, { serverUrl: 'https://ntfy.example.test' }, [a.id, b.id]);
    const one = await channel(organization.id, type, { serverUrl: 'https://ntfy.example.test' }, [b.id]);
    await processAlertChecks(data('checks_failing', 2), sendMail);
    const jobs = enqueue.mock.calls.map(([job]) => job);
    expect(jobs).toHaveLength(2);
    const { render } = jobs.find((job) => job.channelId === both);
    expect(render).toMatchObject({ kind: type, message: { title: '2 alert rules cannot be checked', action: 'trigger', occurredAt: AT } });
    expect(render.message.body).toContain('Rule a: The query took too long.');
    expect(render.message.link).toMatch(/\/dashboard\/alerts$/);
    expect(jobs.find((job) => job.channelId === one).render.message.title).toBe('Alert rule cannot be checked: Rule b');

    enqueue.mockClear();
    await processAlertChecks(data('checks_stopped', 0), sendMail);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a recovery retires the failure message still being retried, unless other rules of it still fail', async () => {
    const { organization, a, b, data } = await scene();
    const id = await channel(organization.id, 'telegram', {}, [a.id, b.id]);
    await processAlertChecks(data('checks_failing', 2), sendMail);
    const { render } = enqueue.mock.calls[0][0];
    const waiting = await db
      .insertInto('webhook_deliveries')
      .values({
        organization_id: organization.id,
        event_type: 'channel.notification',
        event_id: randomUUID(),
        url: 'https://api.telegram.org',
        status: 'failed',
        metadata: { channelId: id, render } as never,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const status = async () =>
      (
        await db
          .selectFrom('webhook_deliveries')
          .select('status')
          .where('id', '=', waiting.id)
          .where('organization_id', '=', organization.id)
          .executeTakeFirstOrThrow()
      ).status;

    await processAlertChecks({ ...data('checks_recovered', 1), rules: [checked(a.id, 'Rule a')] }, sendMail);
    expect(await status()).toBe('failed');
    await processAlertChecks({ ...data('checks_recovered', 0), rules: [checked(b.id, 'Rule b')] }, sendMail);
    expect(await status()).toBe('dead');
    expect(enqueue.mock.calls.map(([job]) => job.render.message.action)).toEqual(['trigger', 'resolve', 'resolve']);
  });

  it('a message that lay in the queue for hours is not sent, and its rules are told anew', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { organization, user, a, b, data } = await scene();
    await channel(organization.id, 'email', { recipients: ['both@example.com'] }, [a.id]);
    await channel(organization.id, 'pagerduty', { routingKey: 'k'.repeat(32) }, [a.id, b.id]);
    const at = minutesAgo(180);
    const checks = { failingSince: minutesAgo(200), told: true, toldAt: at, tells: 1 };
    for (const r of [a, b]) {
      await db.updateTable('alert_rules').set({ metadata: { checks } }).where('id', '=', r.id).where('organization_id', '=', organization.id).execute();
    }
    const told = async () =>
      (await db.selectFrom('alert_rules').select('metadata').where('organization_id', '=', organization.id).execute())
        .filter((r) => (r.metadata as { checks: { told?: boolean } }).checks.told).length;

    // A stale "works again" closes nothing while rules still fail.
    await processAlertChecks({ ...data('checks_recovered', 0), at, offered_at: at }, sendMail);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await told()).toBe(2);
    await processAlertChecks({ ...data('checks_failing', 2), at, offered_at: at }, sendMail);
    expect(enqueue).not.toHaveBeenCalled();
    expect(await told()).toBe(0);
    // None fails any more as far as people know: the incident is closed, in silence.
    await processAlertChecks({ ...data('checks_recovered', 0), at, offered_at: at }, sendMail);
    expect(enqueue.mock.calls.map(([job]) => job.payload.event_action)).toEqual(['resolve']);
    expect(sendMail).not.toHaveBeenCalled();
    expect(await db.selectFrom('notifications').selectAll().where('user_id', '=', user.id).execute()).toEqual([]);

    // One the queue refused for hours and took now is news.
    enqueue.mockClear();
    await processAlertChecks({ ...data('checks_failing', 2), at }, sendMail);
    expect(sendMail).toHaveBeenCalledTimes(1);
  });

  it('a destination that fails does not stop the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { organization, a, data } = await scene();
    await channel(organization.id, 'email', { recipients: ['both@example.com'] }, [a.id]);
    await channel(organization.id, 'webhook', { url: 'https://example.com/hook' }, [a.id]);
    sendMail.mockRejectedValue(new Error('smtp down'));
    await processAlertChecks(data('checks_failing', 1), sendMail);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe('texts and keys', () => {
  it('says that a firing rule is not up to date, and lists at most 20 rules', () => {
    expect(checksCopy('checks_failing', [checked('1', 'One', { firing: true })]).message).toContain('It was firing at the last check that worked');
    expect(checksCopy('checks_failing', [checked('1', 'One')]).message).not.toContain('firing');
    const many = checksCopy('checks_failing', Array.from({ length: 25 }, (_, i) => checked(String(i), `Rule ${i}`)));
    expect(many.lines).toHaveLength(21);
    expect(many.lines[20]).toBe('and 5 more');
  });

  it('has one queue key per message', () => {
    const data = (kind: AlertChecksNotificationData['kind'], id: string): AlertChecksNotificationData => ({
      kind, rule_id: id, rule_name: 'x', organization_id: 'o', at: AT, offered_at: AT, still_failing: 1, rules: [checked(id, 'x')],
    });
    const key = alertNotificationJobKey(data('checks_failing', 'a'));
    expect(key).toMatch(/^alert-checks-failing-\d+-[0-9a-f]{16}$/);
    expect(alertNotificationJobKey(data('checks_failing', 'b'))).not.toBe(key);
    expect(alertNotificationJobKey(data('checks_recovered', 'a'))).not.toBe(key);
  });
});
