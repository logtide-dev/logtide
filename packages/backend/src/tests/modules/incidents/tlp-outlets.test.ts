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
import { notifyVolume } from '../../../modules/siem/detectors/volume/notify.js';
import { deleteIncident, mergeIncidents } from '../../../modules/siem/incident-actions.js';
import { processAlertNotification } from '../../../queue/jobs/alert-notification.js';
import { processDomainExpiryNotification } from '../../../queue/jobs/domain-expiry-notification.js';
import { processIncidentNotification } from '../../../queue/jobs/incident-notification.js';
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
const LEAKS = /CANARY|203\.0\.113\.77/;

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
    await notifyVolume({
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
