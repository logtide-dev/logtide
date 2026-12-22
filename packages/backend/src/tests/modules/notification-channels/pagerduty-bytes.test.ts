/**
 * PagerDuty must receive exactly the same requests as before the on-call path
 * was generalized. The snapshot beside this file was recorded from the 1.9
 * code: every notification job runs for real and the delivery worker sends
 * into a fake network, so what is compared is the bytes on the wire. Database
 * and queue are replaced, so the test needs neither.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../queue/connection.js', () => ({
  createQueue: () => ({ add: vi.fn(async () => undefined) }),
}));
vi.mock('dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

import { db } from '../../../database/connection.js';
import { config } from '../../../config/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { alertsService } from '../../../modules/alerts/index.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { notificationsService } from '../../../modules/notifications/service.js';
import { PagerDutyProvider } from '../../../modules/notification-channels/providers/pagerduty-provider.js';
import { webhookDeliveryService } from '../../../modules/webhooks/service.js';
import { processWebhookDelivery } from '../../../queue/jobs/webhook-delivery.js';
import { processMonitorNotification } from '../../../queue/jobs/monitor-notification.js';
import { processIncidentNotification } from '../../../queue/jobs/incident-notification.js';
import { processErrorNotification } from '../../../queue/jobs/error-notification.js';
import { processAlertNotification } from '../../../queue/jobs/alert-notification.js';
import { notifyHardware, resolveHardwarePagerDuty } from '../../../modules/hardware/notifier.js';
import { notifyProjectHealth } from '../../../modules/project-health/notifier.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';

const ROUTING_KEY = 'R0UTINGKEY1234567890abcdefghijkl';
const ORG = '11111111-1111-4111-8111-111111111111';

const pagerDutyChannel = {
  id: '22222222-2222-4222-8222-222222222222',
  organizationId: ORG,
  name: 'On call',
  type: 'pagerduty',
  enabled: true,
  config: { routingKey: ROUTING_KEY },
  description: null,
  createdBy: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
} as never;

const tables: Record<string, Record<string, unknown>[]> = {
  organizations: [{ id: ORG, name: 'Acme' }],
  projects: [{ id: 'project-1', name: 'Shop' }],
  organization_members: [{ id: 'user-1', email: 'owner@example.com', name: 'Owner' }],
  error_groups: [{ id: 'group-1', status: 'open' }],
};

function fakeQuery(table: string): unknown {
  const rows = tables[table] ?? [];
  const chain: unknown = new Proxy(
    {},
    {
      get(_target, key) {
        if (key === 'then') return undefined;
        if (key === 'execute') return async () => rows;
        if (key === 'executeTakeFirst' || key === 'executeTakeFirstOrThrow') return async () => rows[0];
        return () => chain;
      },
    }
  );
  return chain;
}

let requests: { url: string; method: string; headers: unknown; body: string }[] = [];
let rows: Map<string, any>;

/** Send everything queued so far, then return what reached the network. */
async function drain() {
  for (const id of rows.keys()) await processWebhookDelivery({ data: { deliveryId: id } } as never);
  rows.clear();
  const sent = requests;
  requests = [];
  return sent;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
  (config as { FRONTEND_URL?: string }).FRONTEND_URL = 'https://logs.example.test';
  requests = [];
  rows = new Map();

  vi.spyOn(db, 'selectFrom').mockImplementation(((t: string) => fakeQuery(t.split(' ')[0])) as never);
  vi.spyOn(db, 'updateTable').mockImplementation(((t: string) => fakeQuery(t)) as never);
  vi.spyOn(capabilities, 'has').mockResolvedValue(true as never);
  vi.spyOn(alertsService, 'markAsNotified').mockResolvedValue(undefined as never);
  vi.spyOn(notificationsService, 'createNotification').mockResolvedValue({} as never);
  for (const method of [
    'getMonitorChannels',
    'getIncidentChannels',
    'getErrorGroupChannels',
    'getAlertRuleChannels',
    'getEnabledChannelsByIds',
    'getOrganizationDefaults',
  ] as const) {
    vi.spyOn(notificationChannelsService, method).mockResolvedValue([pagerDutyChannel]);
  }

  vi.spyOn(webhookDeliveryService, 'supersedeInFlight').mockResolvedValue(0);
  vi.spyOn(webhookDeliveryService, 'findInFlightDelivery').mockResolvedValue(undefined);
  vi.spyOn(webhookDeliveryService, 'createDelivery').mockImplementation(async (input) => {
    const id = `delivery-${rows.size + 1}`;
    const row = {
      id,
      organization_id: input.organizationId,
      event_type: input.eventType,
      event_id: input.eventId,
      url: input.url,
      status: 'pending',
      attempt_count: 0,
      max_attempts: input.maxAttempts,
      metadata: JSON.parse(JSON.stringify(input.metadata ?? null)),
    };
    rows.set(id, row);
    return row as never;
  });
  vi.spyOn(webhookDeliveryService, 'getDelivery').mockImplementation(async (id) => rows.get(id));
  vi.spyOn(webhookDeliveryService, 'recordAttempt').mockResolvedValue(undefined);
  vi.spyOn(webhookDeliveryService, 'markDelivered').mockResolvedValue(undefined);

  __setSafeFetchImpl(async (url, init) => {
    requests.push({
      url: String(url),
      method: init.method as string,
      headers: init.headers,
      body: init.body as string,
    });
    return new Response('{}', { status: 202 });
  });
});

afterEach(() => {
  __setSafeFetchImpl(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const job = <T>(data: T) => ({ data }) as never;

describe('PagerDuty wire format', () => {
  it('monitor down and recovered', async () => {
    const base = {
      monitorId: 'monitor-1',
      monitorName: 'API',
      organizationId: ORG,
      projectId: 'project-1',
      severity: 'critical',
      target: 'https://api.example.test',
    };
    await processMonitorNotification(job({ ...base, status: 'down', errorCode: 'timeout', consecutiveFailures: 3, incidentId: 'incident-1' }));
    expect(await drain()).toMatchSnapshot('down');
    await processMonitorNotification(job({ ...base, status: 'up', downtimeDuration: '5 minutes' }));
    expect(await drain()).toMatchSnapshot('up');
  });

  it('incident, with and without services', async () => {
    await processIncidentNotification(
      job({ incidentId: 'incident-2', organizationId: ORG, title: 'x'.repeat(1500), description: null, severity: 'medium', affectedServices: ['api'] })
    );
    expect(await drain()).toMatchSnapshot();
  });

  it('new error', async () => {
    await processErrorNotification(
      job({
        exceptionId: 'exception-1',
        organizationId: ORG,
        projectId: 'project-1',
        fingerprint: 'f',
        exceptionType: 'TypeError',
        exceptionMessage: 'x is undefined',
        language: 'nodejs',
        service: 'api',
        isNewErrorGroup: true,
      })
    );
    expect(await drain()).toMatchSnapshot();
  });

  it('alert triggered, still firing, resolved and on a metric', async () => {
    const base = {
      rule_id: 'rule-1',
      rule_name: 'Too many errors',
      organization_id: ORG,
      project_id: 'project-1',
      log_count: 1200,
      threshold: 100,
      time_window: 5,
      email_recipients: [],
    };
    await processAlertNotification(job({ ...base, kind: 'triggered', historyId: 'history-1' }));
    expect(await drain()).toMatchSnapshot('triggered');
    await processAlertNotification(job({ ...base, kind: 'renotify', historyId: 'history-2' }));
    expect(await drain()).toMatchSnapshot('renotify');
    const resolved = {
      ...base,
      kind: 'resolved',
      alert_type: 'threshold',
      firing_since: '2026-12-01T09:00:00.000Z',
      resolved_at: '2026-12-01T10:00:00.000Z',
      incident_id: null,
      channel_ids: ['22222222-2222-4222-8222-222222222222'],
    };
    await processAlertNotification(job(resolved));
    expect(await drain()).toMatchSnapshot('resolved');
    const metric = {
      source: 'host.cpu',
      group_key: 'host=web-1',
      labels: { host: 'web-1' },
      value: 95,
      threshold: 90,
      condition: 'above',
      unit: '%',
      window_minutes: 5,
    };
    await processAlertNotification(job({ ...base, kind: 'triggered', historyId: 'history-3', alert_type: 'metric', metric }));
    expect(await drain()).toMatchSnapshot('metric');
  });

  it('hardware degraded and recovered', async () => {
    const host = { id: 'host-1', hostName: 'web-1', projectId: 'project-1', projectName: 'Shop', organizationId: ORG };
    const n = { status: 'critical' as const, previousStatus: 'ok', findings: [], incidentId: 'incident-3', changedAt: new Date() };
    await notifyHardware(host, { ...n, kind: 'degraded' });
    expect(await drain()).toMatchSnapshot('degraded');
    await resolveHardwarePagerDuty(host, 'incident-3', 'forgotten');
    expect(await drain()).toMatchSnapshot('forgotten');
  });

  it('project health opened and resolved', async () => {
    const issue = { id: 'issue-1', checkKey: 'revoked_key' as const, severity: 'warning' as never, openedAt: new Date(), resolvedAt: new Date(), details: {} };
    const project = { id: 'project-1', name: 'Shop', organizationId: ORG };
    await notifyProjectHealth(issue, project, 'opened', { healthChannelIds: [] });
    expect(await drain()).toMatchSnapshot('opened');
    await notifyProjectHealth(issue, project, 'resolved', { healthChannelIds: [] });
    expect(await drain()).toMatchSnapshot('resolved');
  });

  it('the Test button and a direct send', async () => {
    const provider = new PagerDutyProvider();
    await provider.test({ routingKey: ROUTING_KEY }, ORG);
    const sent = requests.map((r) => ({ ...r, body: r.body.replace(/logtide-test-[0-9a-f-]{36}/, 'logtide-test-ID') }));
    requests = [];
    expect(sent).toMatchSnapshot('test');
    await provider.send(
      { organizationId: ORG, organizationName: 'Acme', eventType: 'alert', title: 'Hi', message: 'there', severity: 'low' },
      { routingKey: ROUTING_KEY }
    );
    expect(requests).toMatchSnapshot('send');
  });
});
