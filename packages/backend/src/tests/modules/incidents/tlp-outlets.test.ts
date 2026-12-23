/**
 * TLP:RED on every way out. Each outlet is driven with an incident whose every
 * text carries a canary, and what actually leaves (HTTP bodies and emails) is
 * searched for it. Real database, dispatcher and delivery job; only the network
 * and the queue are replaced.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';

const net = vi.hoisted(() => ({
  requests: [] as { url: string; body: string }[],
  mails: [] as Record<string, unknown>[],
}));

vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({
      sendMail: vi.fn(async (mail: Record<string, unknown>) => {
        net.mails.push(mail);
        return { messageId: 'x' };
      }),
    }),
  },
}));
const record = vi.hoisted(() => async (url: string, init: { body?: unknown } = {}) => {
  net.requests.push({ url, body: String(init.body ?? '') });
  return new Response('{}', { status: 200 });
});
vi.mock('../../../utils/ssrf-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ssrf-guard.js')>()),
  safeFetch: vi.fn(record),
}));
vi.mock('../../../queue/connection.js', () => ({ createQueue: () => ({ add: vi.fn(async () => undefined) }) }));

import { db } from '../../../database/index.js';
import { safeFetch } from '../../../utils/ssrf-guard.js';
import { alertsService } from '../../../modules/alerts/index.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { digestGenerator } from '../../../modules/digests/generator.js';
import { notifyHardware, resolveHardwarePagerDuty } from '../../../modules/hardware/notifier.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { incidentsCsv } from '../../../modules/incidents/csv.js';
import { viewIncidentDetail } from '../../../modules/mcp/views/security.js';
import { restrictedContext } from '../../../modules/incidents/outgoing.js';
import { EmailProvider } from '../../../modules/notification-channels/providers/email-provider.js';
import { deliverVolumeNotice } from '../../../modules/siem/detectors/volume/notify.js';
import { createFromDetections, deleteIncident, mergeIncidents } from '../../../modules/siem/incident-actions.js';
import { hiddenNames } from '../../../modules/incidents/hidden-names.js';
import { saveRiskSettings } from '../../../modules/siem/risk/settings.js';
import { inheritedLabel } from '../../../modules/incidents/inherited-label.js';
import { entitiesOf } from '../../../modules/siem/grouping/entity.js';
import { groupDetections } from '../../../modules/siem/grouping/group.js';
import { flushNotices } from '../../../modules/siem/grouping/notify.js';
import { recordDetections } from '../../../modules/siem/grouping/record.js';
import type { LogEntry } from '../../../modules/sigma/detection-engine.js';
import { processAlertNotification, sendAlertMail } from '../../../queue/jobs/alert-notification.js';
import { processAlertChecks } from '../../../queue/jobs/alert-checks.js';
import { processDomainExpiryNotification } from '../../../queue/jobs/domain-expiry-notification.js';
import { incidentNotificationQueue, processIncidentNotification } from '../../../queue/jobs/incident-notification.js';
import { processMonitorNotification } from '../../../queue/jobs/monitor-notification.js';
import { processWebhookDelivery } from '../../../queue/jobs/webhook-delivery.js';
import {
  createTestAlertRule,
  createTestContext,
  createTestSigmaRule,
} from '../../helpers/factories.js';
import { createTestMonitor, insertIncident } from './fixtures.js';

const CANARY = 'CANARY';
const ADDRESS = '203.0.113.77';
// Hosts and users are stored in lower case.
const LEAKS = /canary|203\.0\.113\.77/i;

const CHANNEL_CONFIGS: Record<string, Record<string, unknown>> = {
  email: { recipients: ['soc@example.com'] },
  webhook: { url: 'https://hooks.example.test/generic' },
  telegram: { botToken: 'bot-token', chatId: '1' },
  pushover: { userKey: 'user-key', appToken: 'app-token' },
  ntfy: { serverUrl: 'https://ntfy.example.test', topic: 'topic' },
  jsm: { apiKey: 'jsm-key' },
  pagerduty: { routingKey: 'r'.repeat(32) },
};
const SLACK = 'https://hooks.slack.com/services/T000/B000/XXXX';

let ctx: Awaited<ReturnType<typeof createTestContext>>;
let orgId: string;
let channels: any[];

beforeEach(async () => {
  net.requests.length = 0;
  net.mails.length = 0;
  ctx = await createTestContext();
  orgId = ctx.organization.id;
  channels = [
    ...Object.entries(CHANNEL_CONFIGS),
    ['webhook', { url: SLACK }] as [string, Record<string, unknown>],
  ].map(([type, config]) => ({
    id: crypto.randomUUID(),
    organizationId: orgId,
    name: type,
    type,
    enabled: true,
    config,
  }));
  for (const method of [
    'getMonitorChannels',
    'getIncidentChannels',
    'getAlertRuleChannels',
    'getSigmaRuleChannels',
    'getEnabledChannelsByIds',
    'getOrganizationDefaults',
  ] as const) {
    vi.spyOn(notificationChannelsService, method).mockImplementation(async () => channels);
  }
  vi.spyOn(notificationChannelsService, 'getChannel').mockImplementation(
    async (id: string) => channels.find((c) => c.id === id) ?? null
  );
  vi.spyOn(alertsService, 'markAsNotified').mockResolvedValue(undefined as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const job = <T>(data: T) => ({ id: 'job', data }) as never;

const deliveries = () =>
  db.selectFrom('webhook_deliveries').selectAll().where('organization_id', '=', orgId).execute();

/** Runs the delivery job for everything still waiting. */
async function deliver() {
  for (const d of await deliveries()) {
    if (d.status === 'pending' || d.status === 'failed') await processWebhookDelivery(job({ deliveryId: d.id }));
  }
}

/** Everything that left, addresses of the destinations aside. */
const sent = () =>
  JSON.stringify([
    net.requests,
    // The HTML carries the layout of LogTide; subject and both bodies are searched.
    net.mails.map((m) => [m.subject, m.html, m.text]),
  ]);

/** Every kind of destination was reached and none heard anything. */
async function expectRestricted(incidentId: string, opts: { email?: boolean; hosts?: string[] } = {}) {
  await deliver();
  expect(net.requests.length).toBeGreaterThan(0);
  expect(sent()).not.toMatch(LEAKS);
  for (const request of net.requests) {
    // A PagerDuty resolve carries only the keys.
    if (!request.body.includes('"event_action":"resolve"') && !request.url.includes('/close')) {
      expect(request.body, request.url).toContain(incidentId);
    }
  }
  for (const host of opts.hosts ?? []) {
    expect(net.requests.map((r) => new URL(r.url).host)).toContain(host);
  }
  if (opts.email !== false) {
    expect(net.mails.length).toBeGreaterThan(0);
    for (const mail of net.mails) {
      expect(mail.subject).toBe('An incident changed (TLP:RED)');
      expect(mail.text).toContain(`/dashboard/incidents/${incidentId}`);
    }
  }
  // The delivery log keeps the dedup key as it was made, to pair a resolve with
  // its trigger; on the wire it is checked above.
  const stored = (await deliveries()).map((d) => d.metadata?.payload ?? d.metadata?.render);
  expect(JSON.stringify(stored, (key, value) => (/^dedup_?key$/i.test(key) ? undefined : value))).not.toMatch(LEAKS);
}

const ALL_HOSTS = [
  'hooks.example.test',
  'hooks.slack.com',
  'events.pagerduty.com',
  'api.atlassian.com',
  'api.telegram.org',
  'api.pushover.net',
  'ntfy.example.test',
];

async function incident(
  tlp: 'RED' | 'AMBER' | null,
  extra: Partial<Parameters<typeof insertIncident>[0]> = {}
) {
  const row = await insertIncident({
    organizationId: orgId,
    projectId: ctx.project.id,
    severity: 'critical',
    title: `${CANARY} brute force from ${ADDRESS}`,
    ...extra,
  });
  await db
    .updateTable('incidents')
    .set({
      tlp,
      description: `${CANARY} analyst words`,
      affected_services: [`${CANARY}-service`],
      case_reference: `${CANARY}-1234`,
    })
    .where('id', '=', row.id)
    .execute();
  return row.id;
}

const raise = (id: string) => db.updateTable('incidents').set({ tlp: 'RED' }).where('id', '=', id).execute();

const incidentJob = (incidentId: string, extra: Record<string, unknown> = {}) =>
  job({
    incidentId,
    organizationId: orgId,
    title: `${CANARY} brute force from ${ADDRESS}`,
    description: `New in this incident: ${CANARY} rule.`,
    severity: 'critical',
    affectedServices: [`${CANARY}-service`],
    ...extra,
  });

describe('incident notices', () => {
  it('say everything without a label, so the canary does travel', async () => {
    await processIncidentNotification(incidentJob(await incident(null)));
    await deliver();
    expect(sent()).toMatch(LEAKS);
    expect(new Set(net.requests.map((r) => new URL(r.url).host))).toEqual(new Set(ALL_HOSTS));
  });

  it.each([undefined, 'updated'])('keep a RED incident to its link (%s)', async (kind) => {
    const id = await incident('RED');
    await processIncidentNotification(incidentJob(id, { kind, noticeId: 'n1' }));
    await expectRestricted(id, { hosts: ALL_HOSTS });
  });

  it('cut the RED lines out of a summary, and keep the others', async () => {
    const red = await incident('RED');
    const other = await incident(null, { title: 'visible incident' });
    await processIncidentNotification(
      job({
        kind: 'summary',
        noticeId: 's1',
        incidentId: null,
        organizationId: orgId,
        title: '12 security incidents in the last hour',
        description: 'Too many to send one message each.',
        severity: 'critical',
        affectedServices: null,
        incidents: [
          { id: red, title: `${CANARY} from ${ADDRESS}`, severity: 'critical' },
          { id: other, title: 'visible incident', severity: 'low' },
        ],
      })
    );
    await deliver();
    expect(sent()).not.toMatch(LEAKS);
    expect(sent()).toContain('visible incident');
    expect(sent()).toContain('TLP:RED incident');
    expect(sent()).not.toContain('Critical');
  });

  it('give each summary its own key and a link to the list', async () => {
    const summary = (noticeId: string) =>
      job({
        kind: 'summary',
        noticeId,
        incidentId: null,
        organizationId: orgId,
        title: '12 security incidents in the last hour',
        description: 'Too many to send one message each.',
        severity: 'high',
        affectedServices: null,
        incidents: [],
      });
    await processIncidentNotification(summary('s1'));
    await processIncidentNotification(summary('s2'));
    const messages = (await deliveries()).flatMap((d) => {
      const render = d.metadata?.render as { kind: string; message: { link: string; dedupKey: string } } | undefined;
      return render?.kind === 'telegram' ? [render.message] : [];
    });
    expect(messages).toHaveLength(2);
    expect(new Set(messages.map((m) => m.dedupKey)).size).toBe(2);
    for (const message of messages) expect(message.link).toMatch(/\/dashboard\/incidents$/);
  });

  it('queued before the label was raised leave without their content', async () => {
    const id = await incident('AMBER');
    await processIncidentNotification(incidentJob(id));
    expect(JSON.stringify(await deliveries())).toMatch(LEAKS);
    await raise(id);
    net.mails.length = 0;
    await expectRestricted(id, { email: false, hosts: ALL_HOSTS });
  });

  it('replayed from the delivery log after the raise leave without their content', async () => {
    const id = await incident(null);
    await processIncidentNotification(incidentJob(id));
    await db
      .updateTable('webhook_deliveries')
      .set({ status: 'dead' })
      .where('organization_id', '=', orgId)
      .execute();
    await raise(id);
    net.requests.length = 0;
    // What the replay route queues: the same delivery job on the same row.
    await db.updateTable('webhook_deliveries').set({ status: 'pending' }).where('organization_id', '=', orgId).execute();
    net.mails.length = 0;
    await expectRestricted(id, { email: false });
  });

  it('retried after a failed first try leave without their content', async () => {
    const id = await incident(null);
    await processIncidentNotification(incidentJob(id));
    vi.mocked(safeFetch).mockImplementation(async () => new Response('down', { status: 503 }));
    await deliver();
    vi.mocked(safeFetch).mockImplementation(record);
    expect((await deliveries()).every((d) => d.status === 'failed')).toBe(true);
    await raise(id);
    net.requests.length = 0;
    net.mails.length = 0;
    await expectRestricted(id, { email: false, hosts: ALL_HOSTS });
  });

  /** A delivered row as the delivery log copies or resets it to send it again. */
  const sendAgain = async (strip = false) => {
    for (const d of await deliveries()) {
      const metadata = { ...(d.metadata as Record<string, unknown>) };
      // A row stored before deliveries said which incident they are about.
      if (strip) delete metadata.incidentRefs;
      await db
        .updateTable('webhook_deliveries')
        .set({ status: 'pending', attempt_count: 0, metadata })
        .where('id', '=', d.id)
        .execute();
    }
    net.requests.length = 0;
    net.mails.length = 0;
  };

  it.each([
    ['sent again', false],
    ['sent again, rows from before the label', true],
  ])('delivered, then %s after the raise, leave without their content', async (_name, strip) => {
    const id = await incident(null);
    await processIncidentNotification(incidentJob(id));
    await deliver();
    expect(sent()).toMatch(LEAKS);
    await raise(id);
    await sendAgain(strip);
    await deliver();
    expect(net.requests.map((r) => new URL(r.url).host)).toEqual(expect.arrayContaining(ALL_HOSTS));
    expect(sent()).not.toMatch(LEAKS);
  });

  it('delivered, the incident raised and deleted, then sent again', async () => {
    const id = await incident(null);
    await processIncidentNotification(incidentJob(id));
    await deliver();
    await raise(id);
    await deleteIncident(orgId, id, { userId: ctx.user.id });
    await sendAgain();
    await deliver();
    expect(net.requests.length).toBeGreaterThan(0);
    expect(sent()).not.toMatch(LEAKS);
  });

  it('keep an old row that names nothing back while a RED incident exists', async () => {
    await incident('RED');
    await db
      .insertInto('webhook_deliveries')
      .values({
        organization_id: orgId,
        event_type: 'alert.triggered',
        event_id: 'old',
        url: 'https://hooks.example.test/generic',
        status: 'pending',
        max_attempts: 3,
        metadata: { payload: { id: 'evt_1', type: 'alert.triggered', data: { alert_name: `${CANARY} rule` } } },
        last_error: null,
        next_attempt_at: null,
      })
      .execute();
    await deliver();
    expect(net.requests.length).toBe(1);
    expect(sent()).not.toMatch(LEAKS);
  });

  it('of a RED incident deleted before delivery leave without their content', async () => {
    const id = await incident(null);
    await processIncidentNotification(incidentJob(id));
    await raise(id);
    await deleteIncident(orgId, id, { userId: ctx.user.id });
    net.mails.length = 0;
    await expectRestricted(id, { email: false });
  });

  it('of an incident merged into a RED one say nothing either', async () => {
    const older = await incident('RED', { createdAt: new Date(Date.now() - 60_000) });
    const newer = await incident(null);
    await mergeIncidents(orgId, [older, newer], { userId: ctx.user.id });
    await processIncidentNotification(incidentJob(newer));
    await expectRestricted(newer);
  });

  it('give the merged incident the stricter label of the two', async () => {
    const older = await incident(null, { createdAt: new Date(Date.now() - 60_000) });
    const newer = await incident('RED');
    const merged = await mergeIncidents(orgId, [older, newer], { userId: ctx.user.id });
    expect((await incidentsService.getItem(merged!.targetId, orgId))!.tlp).toBe('RED');
  });
});

describe('notices of the rules behind a RED incident', () => {
  async function alertSetup() {
    const rule = await createTestAlertRule({
      organizationId: orgId,
      projectId: ctx.project.id,
      name: `${CANARY} rule`,
    });
    const id = await incident('RED', { source: 'alert', alertRuleId: rule.id });
    const data = {
      rule_id: rule.id,
      rule_name: `${CANARY} rule`,
      organization_id: orgId,
      project_id: ctx.project.id,
      log_count: 1200,
      threshold: 100,
      time_window: 5,
      email_recipients: [] as string[],
    };
    return { rule, id, data };
  }

  it.each(['triggered', 'renotify'])('alert %s', async (kind) => {
    const { id, data } = await alertSetup();
    await processAlertNotification(job({ ...data, kind, historyId: crypto.randomUUID(), incident_id: id }));
    await expectRestricted(id, { hosts: ALL_HOSTS });
  });

  it('alert resolved, also without an incident id after a resolve by hand', async () => {
    const { id, data } = await alertSetup();
    await db.updateTable('incidents').set({ status: 'resolved' }).where('id', '=', id).execute();
    await processAlertNotification(
      job({
        ...data,
        kind: 'resolved',
        alert_type: 'threshold',
        firing_since: '2026-12-01T09:00:00.000Z',
        resolved_at: '2026-12-01T10:00:00.000Z',
        incident_id: null,
      })
    );
    await expectRestricted(id, { email: false, hosts: ALL_HOSTS });
  });

  it('metric alert: the group is not spelled in the dedup key', async () => {
    const { id, data } = await alertSetup();
    await processAlertNotification(
      job({
        ...data,
        kind: 'triggered',
        historyId: crypto.randomUUID(),
        alert_type: 'metric',
        incident_id: id,
        metric: {
          source: 'host.cpu',
          group_key: `service=${CANARY}-service`,
          labels: { service: `${CANARY}-service` },
          value: 95,
          threshold: 90,
          condition: 'above',
          unit: '%',
          window_minutes: 5,
        },
      })
    );
    await expectRestricted(id);
  });

  async function sigmaDetection(incidentId: string | null, key: string | null = null) {
    const rule = await createTestSigmaRule({ organizationId: orgId, title: `${CANARY} sigma` });
    const id = crypto.randomUUID();
    await db
      .insertInto('detection_events')
      .values({
        id,
        time: new Date(),
        organization_id: orgId,
        project_id: ctx.project.id,
        sigma_rule_id: rule.id,
        log_id: crypto.randomUUID(),
        severity: 'critical',
        rule_title: `${CANARY} sigma`,
        service: `${CANARY}-service`,
        log_level: 'error',
        log_message: ADDRESS,
        incident_id: incidentId,
        grouping_key: key,
        grouping_state: incidentId ? 'grouped' : 'pending',
      })
      .execute();
    return {
      rule,
      data: {
        historyId: null,
        kind: 'triggered',
        event_type: 'sigma',
        rule_id: rule.id,
        rule_name: `[Sigma] ${CANARY} sigma`,
        organization_id: orgId,
        project_id: ctx.project.id,
        log_count: 1,
        threshold: 1,
        time_window: 1,
        email_recipients: [],
        webhook_url: 'https://legacy.example.test/hook',
        rule_level: 'critical',
        service: `${CANARY}-service`,
        detection_ids: [id],
      },
    };
  }

  it('Sigma rule, legacy webhook included', async () => {
    const id = await incident('RED');
    const { data } = await sigmaDetection(id);
    await processAlertNotification(job(data));
    await expectRestricted(id);
  });

  it('Sigma rule whose detection is still to be grouped into it', async () => {
    const id = await incident('RED');
    const key = `ip:${ADDRESS}`;
    await db
      .insertInto('incident_grouping_keys')
      .values({ organization_id: orgId, project_id: ctx.project.id, grouping_key: key, incident_id: id })
      .execute();
    const { data } = await sigmaDetection(null, key);
    await processAlertNotification(job(data));
    await expectRestricted(id);
  });

  it.each(['trigger', 'resolve'] as const)('log volume %s, once an analyst put its detection in the incident', async (action) => {
    const id = await incident('RED');
    const { data } = await sigmaDetection(id);
    const [detectionId] = (data as { detection_ids: string[] }).detection_ids;
    await deliverVolumeNotice({
      organizationId: orgId,
      detectorId: crypto.randomUUID(),
      projectId: ctx.project.id,
      severity: 'medium',
      channelIds: channels.map((c) => c.id),
      action,
      key: 'detector:project:hash:high:start',
      title: `Unusually many logs: ${CANARY}-service`,
      message: `${CANARY}-service is writing far more logs than usual`,
      detectionId,
    });
    await expectRestricted(id);
  });

  it('a message handed to the channel providers: same email, and no severity', async () => {
    const id = await incident('RED');
    const context = restrictedContext({ id: orgId, name: 'Acme' }, id);
    expect(context).toMatchObject({ eventType: 'incident', restricted: true });
    expect(context.severity).toBeUndefined();
    expect(await new EmailProvider().send(context, { recipients: ['soc@example.com'] })).toMatchObject({ success: true });
    await deliverVolumeNotice({
      organizationId: orgId, detectorId: crypto.randomUUID(), projectId: null, severity: 'low', channelIds: [], action: 'trigger',
      key: 'k', title: CANARY, message: CANARY, detectionId: (await sigmaDetection(id)).data.detection_ids[0],
    });
    await processIncidentNotification(incidentJob(id));
    expect(net.mails.length).toBeGreaterThan(2);
    // Whoever sends it, the reader cannot tell what it was about.
    expect(new Set(net.mails.map((m) => m.subject))).toEqual(new Set(['An incident changed (TLP:RED)']));
    expect(new Set(net.mails.map((m) => m.text)).size).toBe(1);
  });

  it('incident of an external source', async () => {
    const id = await incident('RED', { source: 'external' });
    await processIncidentNotification(
      job({
        external: true, incidentId: id, organizationId: orgId, title: `${CANARY} from Grafana`, description: ADDRESS,
        severity: 'high', affectedServices: [`${CANARY}-service`],
      })
    );
    await expectRestricted(id, { hosts: ALL_HOSTS });
  });

  it.each(['down', 'up'])('monitor %s', async (status) => {
    const monitor = await createTestMonitor({ organizationId: orgId, projectId: ctx.project.id, name: `${CANARY} api` });
    const id = await incident('RED', { source: 'monitor', monitorId: monitor.id });
    await processMonitorNotification(
      job({
        monitorId: monitor.id,
        monitorName: `${CANARY} api`,
        organizationId: orgId,
        projectId: ctx.project.id,
        status,
        severity: 'critical',
        target: `https://${CANARY}.example.test`,
        incidentId: id,
      })
    );
    await expectRestricted(id);
  });

  it('domain expiry', async () => {
    const monitor = await createTestMonitor({ organizationId: orgId, projectId: ctx.project.id, name: `${CANARY} domain` });
    const id = await incident('RED', { source: 'monitor', monitorId: monitor.id });
    await processDomainExpiryNotification({
      monitorId: monitor.id,
      monitorName: `${CANARY} domain`,
      organizationId: orgId,
      projectId: ctx.project.id,
      status: 'down',
      severity: 'critical',
      target: `${CANARY}.example.test`,
      incidentId: id,
      domainExpiry: {
        noticeId: 'n1',
        kind: 'expired',
        phase: 'expired',
        previousPhase: 'critical',
        expiresAt: '2026-12-01T00:00:00.000Z',
        daysRemaining: 0,
      },
    } as never);
    await expectRestricted(id);
  });

  it('hardware, and the PagerDuty resolve', async () => {
    const id = await incident('RED', { source: 'manual' });
    const host = {
      id: crypto.randomUUID(),
      hostName: `${CANARY}-host`,
      projectId: ctx.project.id,
      projectName: 'Shop',
      organizationId: orgId,
    };
    await notifyHardware(host, {
      kind: 'degraded',
      status: 'critical',
      previousStatus: 'ok',
      findings: [{ hwId: 'x', message: `${CANARY} disk` } as never],
      incidentId: id,
      changedAt: new Date(),
    });
    await expectRestricted(id, { hosts: ALL_HOSTS });
    net.requests.length = 0;
    await resolveHardwarePagerDuty(host, id, 'recovered');
    await deliver();
    expect(sent()).not.toMatch(LEAKS);
  });
});

describe('first notice of an incident that goes on from a labelled one', () => {
  const entitiesIn = (log: LogEntry) => entitiesOf(log, { proxies: [] });

  /** Stores and groups one detection of the attacker, as the Sigma job does. */
  async function detect(level: string, metadata: Record<string, unknown>, message = `probe from ${ADDRESS}`) {
    const rule = await createTestSigmaRule({ organizationId: orgId, title: `${CANARY} sigma`, level });
    const log = {
      id: crypto.randomUUID(), service: `${CANARY}-service`, level: 'error', message,
      metadata, time: new Date(),
    } as unknown as LogEntry;
    const { ids } = await recordDetections({
      organizationId: orgId,
      projectId: ctx.project.id,
      logs: [log],
      matches: [{ logIndex: 0, sigmaRuleId: rule.id, ruleTitle: rule.title, ruleLevel: level }],
      entities: () => entitiesIn(log),
    });
    const outcome = await groupDetections(ids as string[], orgId);
    return { id: ids[0]!, opened: outcome.opened };
  }

  const close = async (id: string) => {
    await incidentsService.update(id, orgId, { tlp: 'RED' }, ctx.user.id);
    await incidentsService.update(id, orgId, { status: 'resolved' }, ctx.user.id);
  };

  /** The notice really queued for the incident, sent everywhere. */
  async function firstNotice(incidentId: string) {
    const add = vi.mocked(incidentNotificationQueue.add);
    add.mockClear();
    await flushNotices(orgId);
    const data = add.mock.calls.map((c) => c[1]).find((d) => d.incidentId === incidentId);
    expect(data).toBeDefined();
    await processIncidentNotification(job(data));
  }

  const row = (id: string) => db.selectFrom('incidents').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
  const labelNotes = (id: string) =>
    db.selectFrom('incident_history').select(['new_value', 'metadata']).where('incident_id', '=', id).where('action', '=', 'tlp_change').execute();

  it('the attacker comes back: nothing of it leaves, until an analyst lowers the label', async () => {
    const first = await detect('critical', { client_ip: ADDRESS });
    await close(first.opened[0]);
    const second = await detect('critical', { client_ip: ADDRESS });
    const [id] = second.opened;
    expect(await row(id)).toMatchObject({ previous_incident_id: first.opened[0], tlp: 'RED' });
    expect((await row(id)).title).toContain(ADDRESS);
    expect(await labelNotes(id)).toEqual([
      { new_value: 'RED', metadata: { reason: 'inherited', from: 'previous', fromIncidentId: first.opened[0] } },
    ]);
    await firstNotice(id);
    await expectRestricted(id, { hosts: ALL_HOSTS });

    await incidentsService.update(id, orgId, { tlp: null }, ctx.user.id);
    net.requests.length = 0;
    await processIncidentNotification(incidentJob(id));
    await deliver();
    expect(sent()).toMatch(LEAKS);
    // The next one follows what the analyst decided.
    await incidentsService.update(id, orgId, { status: 'resolved' }, ctx.user.id);
    const third = await detect('critical', { client_ip: ADDRESS });
    expect(await row(third.opened[0])).toMatchObject({ previous_incident_id: id, tlp: null });
    expect(await labelNotes(third.opened[0])).toEqual([]);
  });

  it('an incident split from it', async () => {
    const { id: detection, opened } = await detect('critical', { client_ip: ADDRESS });
    await incidentsService.update(opened[0], orgId, { tlp: 'RED' }, ctx.user.id);
    const id = await createFromDetections(
      { organizationId: orgId, detectionIds: [detection], move: true },
      { userId: ctx.user.id }
    );
    expect(await row(id)).toMatchObject({ tlp: 'RED' });
    expect(await labelNotes(id)).toMatchObject([{ metadata: { from: 'split', fromIncidentId: opened[0] } }]);
    await firstNotice(id);
    await expectRestricted(id, { hosts: ALL_HOSTS });
  });

  it('one made by hand from an attacker whose last incident had a label', async () => {
    const { opened } = await detect('critical', { client_ip: ADDRESS });
    await close(opened[0]);
    const low = await detect('low', { client_ip: ADDRESS });
    expect(low.opened).toEqual([]);
    const id = await createFromDetections({ organizationId: orgId, detectionIds: [low.id] }, { userId: ctx.user.id });
    expect(await row(id)).toMatchObject({ tlp: 'RED' });
    await firstNotice(id);
    await expectRestricted(id, { hosts: ALL_HOSTS });
  });

  const scoreOn = () =>
    db
      .insertInto('organization_detection_settings')
      .values({ organization_id: orgId, entity_risk_enabled_at: new Date(Date.now() - 86_400_000) })
      .execute();

  it('the risk score of a host the labelled one was about', async () => {
    await scoreOn();
    const host = `${CANARY}-host`.toLowerCase();
    const { opened } = await detect('critical', { client_ip: ADDRESS, host });
    await close(opened[0]);
    // Too weak to open anything but the score of the host, and no address: one in the message would count too.
    const found: string[] = [];
    for (let i = 0; i < 20; i++) found.push(...(await detect('low', { host }, 'probe')).opened);
    const mine = await Promise.all(found.map(row));
    expect(mine.map((i) => i.title)).toEqual([`High risk host: ${host}`]);
    const [risk] = mine;
    expect(risk).toMatchObject({ tlp: 'RED' });
    expect(await labelNotes(risk.id)).toMatchObject([{ new_value: 'RED', metadata: { reason: 'inherited' } }]);
    await firstNotice(risk.id);
    await expectRestricted(risk.id, { hosts: ALL_HOSTS });
  });

  it('when another address reaches the threshold with the host, the incident is about that address', async () => {
    await scoreOn();
    const host = `${CANARY}-host`;
    const { opened } = await detect('critical', { client_ip: ADDRESS, host });
    await close(opened[0]);
    const found: string[] = [];
    for (let i = 0; i < 20; i++) found.push(...(await detect('low', { client_ip: '203.0.113.78', host })).opened);
    const mine = await Promise.all(found.map(row));
    expect(mine.map((i) => i.title)).toEqual(['High risk address: 203.0.113.78']);
  });

  it('a labelled risk incident without detections still hides its host', async () => {
    await scoreOn();
    const host = `${CANARY}-host`.toLowerCase();
    // Twenty attackers, each far from its own threshold.
    const found: string[] = [];
    for (let i = 1; i <= 20; i++) found.push(...(await detect('low', { client_ip: `198.51.100.${i}`, host }, 'probe')).opened);
    const [risk] = await Promise.all(found.map(row));
    expect(risk).toMatchObject({ title: `High risk host: ${host}`, detection_count: 0, tlp: null });
    const said = [`Login on ${host}`];
    expect(await hiddenNames(orgId, said)).toEqual([]);
    await incidentsService.update(risk.id, orgId, { tlp: 'RED' }, ctx.user.id);
    expect(await hiddenNames(orgId, said)).toEqual([host]);
  });

  it('the risk score of a user names nobody outside, whatever the notice and the channel', async () => {
    await saveRiskSettings(orgId, { users: true }, ctx.user.id);
    const found: string[] = [];
    for (let i = 0; i < 20; i++) found.push(...(await detect('low', { user: 'mario.rossi' }, 'probe')).opened);
    const [risk] = await Promise.all(found.map(row));
    expect(risk).toMatchObject({ title: 'A user account reached the risk threshold', tlp: null });

    const expectNobody = async () => {
      await deliver();
      const hosts = net.requests.map((r) => new URL(r.url).host);
      for (const host of ALL_HOSTS) expect(hosts).toContain(host);
      expect(net.mails.length).toBeGreaterThan(0);
      expect(sent()).toContain('A user account reached the risk threshold');
      expect(sent()).not.toMatch(/mario/i);
      net.requests.length = 0;
      net.mails.length = 0;
    };
    await firstNotice(risk.id);
    await expectNobody();
    const base = { organizationId: orgId, title: risk.title, description: 'New in this incident: Login of mario.rossi refused.', severity: 'critical', affectedServices: null };
    await processIncidentNotification(job({ ...base, kind: 'updated', noticeId: 'n1', incidentId: risk.id }));
    await expectNobody();
    await processIncidentNotification(
      job({ ...base, title: '1 more incident', description: 'Too many to send one message each.', kind: 'summary', noticeId: 'n2', incidentId: null, incidents: [{ id: risk.id, title: risk.title }] })
    );
    await expectNobody();
  });

  it('nor does the notice of the incident it is merged into', async () => {
    const [older] = (await detect('critical', { client_ip: '203.0.113.78' }, 'probe')).opened;
    await firstNotice(older);
    await saveRiskSettings(orgId, { users: true }, ctx.user.id);
    const found: string[] = [];
    for (let i = 0; i < 20; i++) found.push(...(await detect('low', { user: 'mario.rossi' }, 'probe')).opened);
    expect((await row(found[0])).title).toBe('A user account reached the risk threshold');
    // Nobody was told about it yet, so the one that stays says it.
    expect(await mergeIncidents(orgId, [found[0], older], { userId: ctx.user.id })).toMatchObject({ targetId: older });
    net.requests.length = 0;
    net.mails.length = 0;
    const add = vi.mocked(incidentNotificationQueue.add);
    add.mockClear();
    await flushNotices(orgId, new Date(Date.now() + 10 * 60_000));
    const notice = add.mock.calls.map((c) => c[1]).find((d) => d.incidentId === older)!;
    await processIncidentNotification(job(notice));
    await deliver();
    expect(net.requests.length).toBeGreaterThan(0);
    expect(sent()).toContain('A user account reached the risk threshold');
    expect(sent()).not.toMatch(/mario/i);
  });

  it('a host of the labelled one joins another incident: nobody outside reads its name', async () => {
    const host = `${CANARY}-host`;
    const other = '203.0.113.78';
    const { opened } = await detect('critical', { client_ip: ADDRESS, host });
    await close(opened[0]);

    /** A detection of an external tool, whose title is written by the tool. */
    const external = async (title: string, metadata: Record<string, unknown>) => {
      const rule = await db
        .insertInto('external_rules')
        .values({ organization_id: orgId, project_id: ctx.project.id, receiver_id: null, external_id: title, title, severity: 'critical' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const log = { id: crypto.randomUUID(), service: 'wazuh', level: 'error', message: 'x', metadata, time: new Date() } as unknown as LogEntry;
      const { ids } = await recordDetections({
        organizationId: orgId, projectId: ctx.project.id, logs: [log],
        matches: [{ logIndex: 0, source: { kind: 'external', externalRuleId: rule.id }, ruleTitle: title, ruleLevel: 'critical' }],
        entities: () => entitiesIn(log),
      });
      return groupDetections(ids as string[], orgId);
    };
    const [id] = (await external('Port scan', { client_ip: other })).opened;
    expect(await row(id)).toMatchObject({ title: `Suspicious activity from ${other}`, tlp: null });
    await firstNotice(id);

    const joined = await external(`Login on ${host} after ${ADDRESS}`, { client_ip: other, host });
    expect(joined.updated).toEqual([id]);
    // An analyst sees it, and the incident keeps the label it had: none.
    expect(await row(id)).toMatchObject({ tlp: null, description: expect.stringContaining(host) });
    net.requests.length = 0;
    net.mails.length = 0;
    const add = vi.mocked(incidentNotificationQueue.add);
    add.mockClear();
    await flushNotices(orgId, new Date(Date.now() + 10 * 60_000));
    const notice = add.mock.calls.map((c) => c[1]).find((d) => d.incidentId === id)!;
    expect(notice.description).toContain(host);
    await processIncidentNotification(job(notice));
    await deliver();
    expect(new Set(net.requests.map((r) => new URL(r.url).host))).toEqual(new Set(ALL_HOSTS));
    expect(net.mails.length).toBeGreaterThan(0);
    expect(sent()).not.toMatch(LEAKS);
    expect(sent()).not.toContain(opened[0]);
    // It is an ordinary notice all the same.
    expect(sent()).toContain('[name withheld]');
    // What other systems route on is as it was.
    const webhook = net.requests.find((r) => r.url === 'https://hooks.example.test/generic')!;
    expect(JSON.parse(webhook.body).data).toMatchObject({ severity: 'critical', affected_services: ['wazuh'] });
    expect(sent()).toContain(other);
    const told = await db.selectFrom('notifications').select('message').where('organization_id', '=', orgId).execute();
    expect(JSON.stringify(told)).toContain(host);

    const period = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() + 60_000) };
    const digest = async () => JSON.stringify(await (digestGenerator as any).calculateSecuritySummary(orgId, period));
    expect(await digest()).toContain('Port scan');
    expect(await digest()).not.toMatch(LEAKS);

    // A rule that cannot be checked is not about the incident, but its name can spell the host.
    net.requests.length = 0;
    net.mails.length = 0;
    const alert = await createTestAlertRule({ organizationId: orgId, projectId: ctx.project.id, name: `Errors of ${host}` });
    const at = new Date().toISOString();
    await processAlertChecks(
      {
        kind: 'checks_failing', rule_id: alert.id, rule_name: alert.name, organization_id: orgId, at, offered_at: at, still_failing: 1,
        rules: [{ id: alert.id, name: alert.name, project_id: null, alert_type: 'threshold', firing: false, since: null, error: `no field ${host}` }],
      },
      sendAlertMail
    );
    await deliver();
    expect(net.requests.length).toBeGreaterThan(0);
    expect(net.mails.length).toBeGreaterThan(0);
    expect(sent()).toContain('Errors of [name withheld]');
    expect(sent()).not.toMatch(LEAKS);

    // Another organization is not concerned, and lowering the label ends it.
    const said = [`${host.toUpperCase()} and ${ADDRESS} and ${other}`];
    expect((await hiddenNames(orgId, said)).sort()).toEqual([ADDRESS, host.toLowerCase()].sort());
    expect(await hiddenNames(orgId, ['Port scan', null])).toEqual([]);
    expect(await hiddenNames((await createTestContext()).organization.id, said)).toEqual([]);
    await incidentsService.update(opened[0], orgId, { tlp: 'AMBER' }, ctx.user.id);
    expect(await hiddenNames(orgId, said)).toEqual([]);
  });

  it('nor the piece of it that a title cut at its full length still shows', async () => {
    const host = `${CANARY}-${'h'.repeat(110)}.corp.example`.toLowerCase();
    const { opened } = await detect('critical', { host }, 'probe');
    await incidentsService.update(opened[0], orgId, { tlp: 'RED' }, ctx.user.id);
    for (const kept of [1, 6, 60, host.length - 1]) {
      const other = (await insertIncident({ organizationId: orgId, title: 'x', source: 'sigma' })).id;
      // As titleFor makes it: a long rule name decides where the host is cut.
      const start = 'Very long rule name of a repository '.repeat(14).slice(0, 497 - ' on '.length - kept);
      const title = `${start} on ${host.slice(0, kept)}...`;
      expect(title).toHaveLength(500);
      expect(await hiddenNames(orgId, [title])).toEqual([host]);
      const base = { organizationId: orgId, severity: 'high', affectedServices: null };
      const notices = [
        { ...base, incidentId: other, title, description: `Rules: ${title}, Port scan.` },
        { ...base, incidentId: other, title: 'x', kind: 'updated', noticeId: `n${kept}`, description: `New in this incident: ${title}, the risk score of host ${host} reached its threshold.` },
        { ...base, incidentId: null, title: '1 more incident', kind: 'summary', noticeId: `s${kept}`, description: null, incidents: [{ id: other, title }] },
      ];
      for (const notice of notices) {
        net.requests.length = 0;
        net.mails.length = 0;
        await processIncidentNotification(job(notice));
        await deliver();
        const reached = net.requests.map((r) => new URL(r.url).host);
        for (const one of ALL_HOSTS) expect(reached).toContain(one);
        expect(net.mails.length).toBeGreaterThan(0);
        expect(sent()).toContain('[name withheld]');
        expect(sent()).not.toMatch(LEAKS);
        expect(sent()).not.toMatch(/ on c+\.{3}|h{10}/);
      }
    }
    // Another name before a cut is nobody's business here.
    expect(await hiddenNames(orgId, ['Very long rule name on somebody...'])).toEqual([]);
  });

  it('a monitor that goes down again', async () => {
    const monitor = await createTestMonitor({ organizationId: orgId, projectId: ctx.project.id, name: `${CANARY} api` });
    const down = async () =>
      (
        await incidentsService.openOrUpdateFromSource({
          organizationId: orgId, projectId: ctx.project.id, source: 'monitor', sourceId: monitor.id,
          title: `${CANARY} api is down`, severity: 'critical', occurredAt: new Date(),
        })
      ).incident.id;
    const first = await down();
    await close(first);
    const id = await down();
    expect(id).not.toBe(first);
    expect(await row(id)).toMatchObject({ tlp: 'RED' });
    expect(await labelNotes(id)).toMatchObject([{ metadata: { from: 'previous', fromIncidentId: first } }]);
    await processMonitorNotification(
      job({
        monitorId: monitor.id, monitorName: `${CANARY} api`, organizationId: orgId, projectId: ctx.project.id,
        status: 'down', severity: 'critical', target: `https://${CANARY}.example.test`, incidentId: id,
      })
    );
    await expectRestricted(id);
  });

  it('takes the strictest, also through a merge, and never from another organization', async () => {
    const amber = await incident('AMBER');
    const red = await incident('RED');
    const merged = await incident(null);
    await db.updateTable('incidents').set({ merged_into_incident_id: red }).where('id', '=', merged).execute();
    const from = (ids: string[], org = orgId) => inheritedLabel(db, org, [{ from: 'previous', ids }]);
    expect(await from([amber])).toMatchObject({ tlp: 'AMBER', incidentId: amber });
    expect(await from([amber, merged])).toMatchObject({ tlp: 'RED', incidentId: merged });
    const other = await createTestContext();
    expect(await from([red], other.organization.id)).toBeNull();
  });
});

describe('digests, exports and MCP', () => {
  it('a digest names no rule, monitor or severity of a RED incident', async () => {
    const rule = await createTestAlertRule({ organizationId: orgId, projectId: ctx.project.id, name: `${CANARY} rule` });
    const monitor = await createTestMonitor({ organizationId: orgId, projectId: ctx.project.id, name: `${CANARY} api` });
    const red = await incident('RED');
    await incident('RED', { source: 'alert', alertRuleId: rule.id });
    await incident('RED', { source: 'monitor', monitorId: monitor.id });
    const sigma = await createTestSigmaRule({ organizationId: orgId, title: `${CANARY} sigma` });
    await db
      .insertInto('detection_events')
      .values({
        time: new Date(Date.now() - 60_000),
        organization_id: orgId,
        project_id: ctx.project.id,
        sigma_rule_id: sigma.id,
        log_id: crypto.randomUUID(),
        severity: 'critical',
        rule_title: `${CANARY} sigma`,
        service: 'api',
        log_level: 'error',
        log_message: 'x',
        mitre_techniques: [`${CANARY}-T1110`],
        incident_id: red,
      })
      .execute();
    await db
      .insertInto('alert_history')
      .values({ rule_id: rule.id, triggered_at: new Date(Date.now() - 60_000), log_count: 5 })
      .execute();
    await db
      .insertInto('monitor_results')
      .values({
        time: new Date(Date.now() - 60_000),
        monitor_id: monitor.id,
        organization_id: orgId,
        project_id: ctx.project.id,
        status: 'down',
        response_time_ms: 10,
      })
      .execute();
    const internals = digestGenerator as unknown as Record<string, (...args: unknown[]) => Promise<any>> & {
      buildPeriod: (f: string) => unknown;
    };
    const period = internals.buildPeriod('daily');
    const report = {
      security: await internals.calculateSecuritySummary(orgId, period),
      alerts: await internals.calculateAlertsSummary(orgId, period),
      activity: await internals.calculateSecurityActivity(orgId, period),
      monitors: await internals.calculateMonitorPerformance(orgId, period),
    };

    expect(JSON.stringify(report)).not.toMatch(LEAKS);
    expect(report.activity.openedBySeverity).toEqual([]);
    expect(report.activity.restrictedLinks.join(' ')).toContain(red);
  });

  it('the CSV export gives a RED incident its label and link only', async () => {
    const id = await incident('RED');
    const { incidents } = await incidentsService.list({ organizationId: orgId });
    const csv = incidentsCsv(incidents);
    expect(csv).not.toMatch(LEAKS);
    const line = csv.split('\r\n')[1];
    expect(line).toContain(`${id},RED,TLP:RED incident,`);
    expect(line).not.toContain('critical');
  });

  it('MCP shows everything to who has access, the label first', async () => {
    const id = await incident('RED');
    const view = viewIncidentDetail((await incidentsService.getItem(id, orgId))!);
    expect(view).toMatchObject({ tlp: 'RED', caseReference: `${CANARY}-1234` });
    expect(view.title).toContain(CANARY);
    expect(Object.keys(view).slice(0, 3)).toEqual(['id', 'tlp', 'handling']);
  });
});
