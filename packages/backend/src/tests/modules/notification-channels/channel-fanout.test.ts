/**
 * What each notification job queues for Telegram, Pushover, ntfy and Jira
 * Service Management. Database and queue are replaced.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../queue/connection.js', () => ({
  createQueue: () => ({ add: vi.fn(async () => undefined) }),
}));

import { db } from '../../../database/connection.js';
import { capabilities } from '../../../capabilities/index.js';
import { alertsService } from '../../../modules/alerts/index.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { notificationsService } from '../../../modules/notifications/service.js';
import { webhookDeliveryService } from '../../../modules/webhooks/service.js';
import { processMonitorNotification } from '../../../queue/jobs/monitor-notification.js';
import { processIncidentNotification } from '../../../queue/jobs/incident-notification.js';
import { processErrorNotification } from '../../../queue/jobs/error-notification.js';
import { processAlertNotification } from '../../../queue/jobs/alert-notification.js';
import { notifyHardware } from '../../../modules/hardware/notifier.js';
import { notifyProjectHealth } from '../../../modules/project-health/notifier.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const SECRET = 'SEGRETO-riconoscibile';

const channel = (type: string, config: Record<string, unknown>) =>
  ({
    id: `channel-${type}`,
    organizationId: ORG,
    name: type,
    type,
    enabled: true,
    config,
    description: null,
    createdBy: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }) as never;

const channels = [
  channel('telegram', { botToken: SECRET, chatId: '1' }),
  channel('pushover', { userKey: SECRET, appToken: SECRET }),
  channel('ntfy', { serverUrl: 'https://ntfy.example.test/base', topic: 'private-topic', token: SECRET }),
  channel('jsm', { apiKey: SECRET }),
];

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

let queued: any[];
let superseded: string[];

beforeEach(() => {
  queued = [];
  superseded = [];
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
    'getSigmaRuleChannels',
    'getEnabledChannelsByIds',
    'getOrganizationDefaults',
  ] as const) {
    vi.spyOn(notificationChannelsService, method).mockResolvedValue(channels);
  }
  vi.spyOn(webhookDeliveryService, 'supersedeInFlight').mockImplementation(async (_org, eventId) => {
    superseded.push(eventId);
    return 0;
  });
  vi.spyOn(webhookDeliveryService, 'findInFlightDelivery').mockResolvedValue(undefined);
  vi.spyOn(webhookDeliveryService, 'createDelivery').mockImplementation(async (input) => {
    queued.push(input);
    return { id: `delivery-${queued.length}` } as never;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const job = <T>(data: T) => ({ data }) as never;
const kinds = () => queued.map((q) => q.metadata.render.kind).sort();
const messageFor = (kind: string) => queued.find((q) => q.metadata.render.kind === kind)?.metadata.render.message;
const reset = () => (queued = []);

const monitor = {
  monitorId: 'monitor-1',
  monitorName: 'API',
  organizationId: ORG,
  projectId: 'project-1',
  severity: 'critical',
};
const alert = {
  rule_id: 'rule-1',
  rule_name: 'Too many errors',
  organization_id: ORG,
  project_id: 'project-1',
  log_count: 1200,
  threshold: 100,
  time_window: 5,
  email_recipients: [],
};
const error = {
  exceptionId: 'exception-1',
  organizationId: ORG,
  projectId: 'project-1',
  fingerprint: 'f',
  exceptionType: 'TypeError',
  exceptionMessage: 'x is undefined',
  language: 'nodejs',
  service: 'api',
};
const ALL = ['jsm', 'ntfy', 'pushover', 'telegram'];
const MESSAGING = ['ntfy', 'pushover', 'telegram'];

/** Nothing queued may hold a secret, the ntfy topic included. */
function expectNoSecrets() {
  const stored = JSON.stringify(queued);
  expect(stored).not.toContain(SECRET);
  expect(stored).not.toContain('private-topic');
}

describe('jobs and the new channels', () => {
  it('monitor down and up reach all four, and on-call closes with the PagerDuty key', async () => {
    await processMonitorNotification(job({ ...monitor, status: 'down' }));
    expect(kinds()).toEqual(ALL);
    expect(messageFor('jsm')).toMatchObject({ action: 'trigger', dedupKey: 'monitor:monitor-1', severity: 'critical' });
    expect(messageFor('ntfy').link).toContain('/dashboard/uptime/monitor-1');
    expect(queued.find((q) => q.metadata.render.kind === 'ntfy').url).toBe('https://ntfy.example.test');
    expectNoSecrets();
    reset();
    await processMonitorNotification(job({ ...monitor, status: 'up' }));
    expect(messageFor('jsm')).toMatchObject({ action: 'resolve', dedupKey: 'monitor:monitor-1' });
    expect(messageFor('telegram')).toMatchObject({ action: 'resolve', title: 'Monitor recovered: API' });
    expect(superseded).toContain('monitor:monitor-1:trigger:channel-jsm');
  });

  it('a repeated error goes to the messaging channels but does not page', async () => {
    await processErrorNotification(job({ ...error, isNewErrorGroup: true }));
    expect(kinds()).toEqual(ALL);
    reset();
    await processErrorNotification(job({ ...error, isNewErrorGroup: false }));
    expect(kinds()).toEqual(MESSAGING);
  });

  it('a single Sigma detection does not page', async () => {
    await processAlertNotification(
      job({ ...alert, event_type: 'sigma', rule_name: '[Sigma] Shadow copy deleted', rule_level: 'critical' })
    );
    expect(kinds()).toEqual(MESSAGING);
    expect(messageFor('telegram')).toMatchObject({ title: 'Detection: Shadow copy deleted', severity: 'critical' });
    expectNoSecrets();
  });

  it('an alert rule pages, and its resolution closes it', async () => {
    await processAlertNotification(job({ ...alert, kind: 'triggered', historyId: 'history-1' }));
    expect(kinds()).toEqual(ALL);
    expect(messageFor('ntfy').title).toBe('Alert triggered: Too many errors (1,200 logs, threshold 100)');
    reset();
    await processAlertNotification(
      job({
        ...alert,
        kind: 'resolved',
        alert_type: 'threshold',
        firing_since: '2026-12-01T09:00:00.000Z',
        resolved_at: '2026-12-01T10:00:00.000Z',
        incident_id: null,
      })
    );
    expect(kinds()).toEqual(ALL);
    expect(messageFor('jsm')).toMatchObject({ action: 'resolve', dedupKey: 'alert:rule-1' });
    expect(messageFor('pushover').body).toContain('back to normal');
  });

  it('pairs the trigger and resolution of each metric group on its own key', async () => {
    const metric = (group_key: string) => ({
      source: 'host.cpu',
      group_key,
      labels: {},
      value: 95,
      threshold: 90,
      condition: 'above',
      unit: '%',
      window_minutes: 5,
    });
    await processAlertNotification(job({ ...alert, kind: 'triggered', historyId: 'h1', alert_type: 'metric', metric: metric('host=a') }));
    expect(messageFor('ntfy').dedupKey).toBe('alert:rule-1:host=a');
    expect(messageFor('jsm').dedupKey).toBe('alert:rule-1:host=a');
  });

  it('incidents, hardware and project health reach all four', async () => {
    await processIncidentNotification(
      job({ incidentId: 'incident-2', organizationId: ORG, title: 'Breach', description: null, severity: 'high', affectedServices: [] })
    );
    expect(kinds()).toEqual(ALL);
    reset();
    await notifyHardware(
      { id: 'host-1', hostName: 'web-1', projectId: 'project-1', projectName: 'Shop', organizationId: ORG },
      { kind: 'degraded', status: 'critical', previousStatus: 'ok', findings: [], incidentId: null, changedAt: new Date() }
    );
    expect(kinds()).toEqual(ALL);
    reset();
    await notifyProjectHealth(
      { id: 'issue-1', checkKey: 'revoked_key', severity: 'warning' as never, openedAt: new Date(), resolvedAt: null, details: {} },
      { id: 'project-1', name: 'Shop', organizationId: ORG },
      'opened',
      { healthChannelIds: [] }
    );
    expect(kinds()).toEqual(ALL);
    expectNoSecrets();
  });
});
