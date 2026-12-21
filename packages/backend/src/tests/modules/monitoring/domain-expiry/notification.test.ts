import { describe, it, expect, beforeEach, vi } from 'vitest';
import { parseWebhookEvent } from '@logtide/shared';
import { createTestContext } from '../../../helpers/index.js';
import {
  processMonitorNotification,
  type MonitorNotificationJob,
} from '../../../../queue/jobs/monitor-notification.js';

const { createNotification, enqueue, pagerDuty, getMonitorChannels } = vi.hoisted(() => ({
  createNotification: vi.fn(),
  enqueue: vi.fn(),
  pagerDuty: vi.fn(),
  getMonitorChannels: vi.fn(),
}));

vi.mock('../../../../modules/notifications/service.js', () => ({
  notificationsService: { createNotification },
}));
vi.mock('../../../../modules/notification-channels/index.js', () => ({
  notificationChannelsService: { getMonitorChannels, getOrganizationDefaults: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../../../modules/notification-channels/dispatch.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  notifyPagerDutyTargets: pagerDuty,
}));
vi.mock('../../../../modules/webhooks/index.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  webhookDispatcher: { enqueue },
}));

let ctx: Awaited<ReturnType<typeof createTestContext>>;

beforeEach(async () => {
  ctx = await createTestContext();
  createNotification.mockReset().mockResolvedValue({ id: 'n' });
  enqueue.mockReset().mockResolvedValue({ deliveryId: 'd' });
  pagerDuty.mockReset().mockResolvedValue(undefined);
  const channel = { organizationId: ctx.organization.id, enabled: true };
  getMonitorChannels.mockReset().mockResolvedValue([
    { ...channel, id: '00000000-0000-0000-0000-000000000041', type: 'webhook', config: { url: 'https://hooks.example.com/d' } },
    { ...channel, id: '00000000-0000-0000-0000-000000000042', type: 'pagerduty', config: { routingKey: 'k'.repeat(32) } },
  ]);
});

async function run(change: Partial<NonNullable<MonitorNotificationJob['domainExpiry']>>) {
  await processMonitorNotification({
    id: '1',
    name: 'monitor-domain-expiry',
    data: {
      monitorId: 'mon-1',
      monitorName: 'Main domain',
      organizationId: ctx.organization.id,
      projectId: ctx.project.id,
      status: 'up',
      severity: 'high',
      target: 'google.com',
      incidentId: null,
      domainExpiry: {
        noticeId: 'n1',
        kind: 'expiring',
        phase: 'warning',
        previousPhase: 'ok',
        expiresAt: '2027-01-10T00:00:00.000Z',
        daysRemaining: 20,
        ...change,
      },
    },
  });
}

describe('domain expiry notification', () => {
  it('warns by webhook and in app, without paging anybody at 30 days', async () => {
    await run({});

    expect(pagerDuty).not.toHaveBeenCalled();
    expect(createNotification.mock.calls[0][0]).toMatchObject({
      title: 'Domain expiring: Main domain',
      message: 'google.com expires on 2027-01-10, in 20 days',
    });
    const envelope = parseWebhookEvent(enqueue.mock.calls[0][0].payload);
    expect(envelope.type).toBe('monitor.domain_expiry');
    expect(envelope.data).toMatchObject({ severity: 'medium', phase: 'warning', domain: 'google.com' });
    expect(JSON.stringify(envelope.data)).not.toContain('down');
  });

  it('pages at the critical phase and resolves on renewal', async () => {
    await run({ phase: 'critical', daysRemaining: 6 });
    expect(pagerDuty.mock.calls[0][1]).toMatchObject({ action: 'trigger', dedupKey: 'monitor:mon-1', severity: 'high' });

    await run({ kind: 'renewed', phase: 'ok', previousPhase: 'critical', daysRemaining: 370 });
    expect(pagerDuty.mock.calls[1][1]).toMatchObject({ action: 'resolve', dedupKey: 'monitor:mon-1' });
    expect(parseWebhookEvent(enqueue.mock.calls[1][0].payload).data).toMatchObject({ change: 'renewed' });
  });

  it('only resolves the page for a silent change', async () => {
    await run({ kind: 'silent', phase: 'ok', previousPhase: 'critical', expiresAt: null, daysRemaining: null });

    expect(pagerDuty.mock.calls[0][1]).toMatchObject({ action: 'resolve' });
    expect(enqueue).not.toHaveBeenCalled();
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('says when the date was last read, when the registry gave no answer since', async () => {
    await run({ lastReadAt: '2026-12-19T10:30:00.000Z', registry: 'unavailable' });
    expect(createNotification.mock.calls[0][0].message).toBe(
      'google.com expires on 2027-01-10, in 20 days. The registry is not answering: date last read on 2026-12-19 10:30 UTC'
    );
    expect(parseWebhookEvent(enqueue.mock.calls[0][0].payload).data).toMatchObject({
      last_read_at: '2026-12-19T10:30:00.000Z',
    });

    await run({ kind: 'expired', phase: 'expired', lastReadAt: '2026-12-19T10:30:00.000Z', registry: 'not_found' });
    expect(createNotification.mock.calls.at(-1)![0].message).toContain('no longer lists the domain');
    expect(pagerDuty.mock.calls.at(-1)![1].details.message).toContain('last read on 2026-12-19');
  });

  it('asks owners for the date without paging or webhooks', async () => {
    await run({ kind: 'needs_date', phase: 'ok', expiresAt: null, daysRemaining: null });
    expect(createNotification.mock.calls[0][0]).toMatchObject({
      title: 'Expiry date needed: Main domain',
      message: 'The registry publishes no expiry date for google.com. Edit the monitor and enter it to get notices.',
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(pagerDuty).not.toHaveBeenCalled();
  });
});
