import crypto from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { generateIncidentEmail } from '../../../lib/email-templates.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { NEW_INCIDENTS_PER_HOUR, openOrUpdateExternal, type ExternalInput } from '../../../modules/incidents/external.js';
import { receiversService } from '../../../modules/receivers/service.js';
import { discordFormatter, slackFormatter } from '../../../modules/webhooks/formatters/index.js';
import { incidentNotificationQueue } from '../../../queue/jobs/incident-notification.js';
import { processReceiverEvent } from '../../../queue/jobs/receiver-event.js';
import { createTestContext } from '../../helpers/factories.js';
import type { ReceiverIncidentSettings } from '@logtide/shared';

const MINUTE = 60_000;

async function setup(settings: ReceiverIncidentSettings = { output: 'incidents' }, adapterType: 'grafana' | 'alertmanager' = 'grafana') {
  const ctx = await createTestContext();
  const receiver = async (name = 'Ops', own = settings) =>
    (await receiversService.createReceiver({ projectId: ctx.project.id, name, adapterType, incidentSettings: own })).id;
  return { ...ctx, orgId: ctx.organization.id, receiverId: await receiver(), receiver };
}

let clock = Date.now();
const message = (receiverId: string, key: string, extra: Partial<ExternalInput> = {}): ExternalInput => ({
  receiverId,
  key,
  status: 'open',
  severity: 'medium',
  title: `Alert ${key}`,
  startedAt: new Date('2026-01-01T00:00:00Z'),
  occurredAt: new Date(),
  receivedAt: new Date((clock += 10)),
  ...extra,
});
const resolved = (receiverId: string, key: string) => message(receiverId, key, { status: 'resolved', startedAt: undefined });

const incidentsOf = (orgId: string) =>
  db.selectFrom('incidents').selectAll().where('organization_id', '=', orgId).orderBy('created_at').orderBy('id').execute();

describe('incidents from external sources', () => {
  let queued: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    queued = vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('opens one, updates it with the same key and tells nobody', async () => {
    const s = await setup();
    const first = await openOrUpdateExternal(message(s.receiverId, 'disk', { link: 'https://grafana.example.org/a' }));
    const again = await openOrUpdateExternal(message(s.receiverId, 'disk', { severity: 'critical' }));
    expect([first.action, again.action]).toEqual(['opened', 'updated']);
    const [incident, ...rest] = await incidentsOf(s.orgId);
    expect(rest).toEqual([]);
    expect(incident).toMatchObject({
      source: 'external', status: 'open', severity: 'critical', receiver_id: s.receiverId,
      project_id: s.project.id, detection_count: 0, title: 'Alert disk',
    });
    expect(queued).not.toHaveBeenCalled();
    const item = await incidentsService.getItem(incident.id, s.orgId);
    expect(item?.sourceRef).toEqual({ kind: 'receiver', id: s.receiverId, name: 'Ops' });
    const events = await incidentsService.listSourceEvents(incident.id, s.orgId);
    expect(events?.map((e) => e.kind)).toEqual(['external_message', 'external_message']);
  });

  it.each([
    ['title and description', { title: 'Mine', description: 'why' }],
    ['severity', { severity: 'high' as const }],
    ['priority', { priority: 'P1' }],
    ['case reference', { caseReference: 'CASE-7' }],
    ['tlp', { tlp: 'AMBER' }],
  ])('only flags the resolution of an incident whose %s somebody changed', async (_what, patch) => {
    const s = await setup();
    const opened = await openOrUpdateExternal(message(s.receiverId, 'k'));
    await incidentsService.update((opened as { incidentId: string }).incidentId, s.orgId, patch as never, s.user.id);
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'k'))).toMatchObject({ action: 'flagged' });
    expect((await incidentsOf(s.orgId))[0].status).toBe('open');
  });

  it.each([
    ['title', { title: 'Mine' }],
    ['priority', { priority: 'P2' }],
    ['severity', { severity: 'low' as const }],
  ])('only flags the resolution after an organization token changed the %s', async (_what, patch) => {
    const s = await setup();
    const opened = await openOrUpdateExternal(message(s.receiverId, 'k'));
    await incidentsService.update((opened as { incidentId: string }).incidentId, s.orgId, patch as never, null);
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'k'))).toMatchObject({ action: 'flagged' });
  });

  it('still closes one only the source has changed', async () => {
    const s = await setup();
    await openOrUpdateExternal(message(s.receiverId, 'k'));
    await openOrUpdateExternal(message(s.receiverId, 'k', { severity: 'critical', title: 'Worse' }));
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'k'))).toMatchObject({ action: 'resolved' });
  });

  it('keeps the title and description an analyst gave the flood incident', async () => {
    const s = await setup();
    let last: { incidentId: string } | undefined;
    for (let i = 0; i <= NEW_INCIDENTS_PER_HOUR; i++) {
      last = (await openOrUpdateExternal(message(s.receiverId, `k${i}`))) as { incidentId: string };
    }
    await incidentsService.update(last!.incidentId, s.orgId, { title: 'Datacenter B is down', description: 'Notes' }, s.user.id);
    await openOrUpdateExternal(message(s.receiverId, 'one-more'));
    const flood = (await incidentsOf(s.orgId)).find((i) => i.id === last!.incidentId);
    expect(flood).toMatchObject({ title: 'Datacenter B is down', description: 'Notes' });
  }, 60_000);

  it('tells about a second firing, but not about a flap', async () => {
    const s = await setup({ output: 'incidents', notify: true });
    const fire = () => openOrUpdateExternal(message(s.receiverId, 'k'));
    const flap = async () => {
      await openOrUpdateExternal(resolved(s.receiverId, 'k'));
      expect(await fire()).toMatchObject({ action: 'reopened' });
    };
    await fire();
    await flap();
    expect(queued).toHaveBeenCalledTimes(1);
    await db
      .updateTable('incidents')
      .set({ notified_at: new Date(Date.now() - 30 * MINUTE) })
      .where('organization_id', '=', s.orgId)
      .execute();
    await flap();
    expect(queued).toHaveBeenCalledTimes(2);
    const keys = queued.mock.calls.map((call: unknown[]) => (call[2] as { jobKey: string }).jobKey);
    expect(new Set(keys).size).toBe(2);
  });

  it('keeps open a generic alert that arrives after a stray resolved, having no start to compare', async () => {
    const s = await setup();
    const early = message(s.receiverId, 'earlier', { startedAt: undefined });
    await openOrUpdateExternal(resolved(s.receiverId, 'k'));
    expect(await openOrUpdateExternal(message(s.receiverId, 'k', { startedAt: undefined }))).toMatchObject({ action: 'opened' });
    // One that was received before its resolved was only processed after it.
    await openOrUpdateExternal(resolved(s.receiverId, 'earlier'));
    expect(await openOrUpdateExternal(early)).toMatchObject({ action: 'resolved' });
  });

  it('writes no line for a repeat that says nothing new', async () => {
    const s = await setup();
    for (let i = 0; i < 5; i++) await openOrUpdateExternal(message(s.receiverId, 'disk'));
    const [incident] = await incidentsOf(s.orgId);
    expect(await incidentsService.listSourceEvents(incident.id, s.orgId)).toHaveLength(1);
  });

  it('a resolved for something never seen does nothing', async () => {
    const s = await setup();
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'never'))).toEqual({ action: 'ignored', reason: 'unknown' });
    expect(await incidentsOf(s.orgId)).toEqual([]);
  });

  it('a late open closes at once after its resolved', async () => {
    const s = await setup();
    const open = message(s.receiverId, 'late');
    await openOrUpdateExternal(resolved(s.receiverId, 'late'));
    expect(await openOrUpdateExternal(open)).toMatchObject({ action: 'resolved' });
    expect(await incidentsOf(s.orgId)).toMatchObject([{ status: 'resolved', title: 'Alert late' }]);
    // The next firing is a new one.
    const next = message(s.receiverId, 'late', { startedAt: new Date(Date.now() + MINUTE) });
    expect(await openOrUpdateExternal(next)).toMatchObject({ action: 'reopened' });
  });

  it.each([
    ['started after the resolution', { startedAt: new Date(Date.now() + MINUTE) }],
    ['arrives long after it', { receivedAt: new Date(Date.now() + 30 * MINUTE) }],
  ])('a remembered resolution does not close an open that %s', async (_what, extra) => {
    const s = await setup();
    await openOrUpdateExternal(resolved(s.receiverId, 'k'));
    expect(await openOrUpdateExternal(message(s.receiverId, 'k', extra))).toMatchObject({ action: 'opened' });
    expect((await incidentsOf(s.orgId))[0].status).toBe('open');
  });

  it('two receivers never share a key', async () => {
    const s = await setup();
    const other = await s.receiver('Second');
    await openOrUpdateExternal(message(s.receiverId, 'same'));
    await openOrUpdateExternal(message(other, 'same'));
    expect(await incidentsOf(s.orgId)).toHaveLength(2);
    expect(await openOrUpdateExternal(resolved(other, 'same'))).toMatchObject({ action: 'resolved' });
    const incidents = await incidentsOf(s.orgId);
    expect(incidents.map((i) => [i.receiver_id, i.status])).toEqual([[s.receiverId, 'open'], [other, 'resolved']]);
  });

  it('two organizations with the same key stay apart', async () => {
    const a = await setup();
    const b = await setup();
    await openOrUpdateExternal(message(a.receiverId, 'same'));
    await openOrUpdateExternal(message(b.receiverId, 'same'));
    expect(await incidentsOf(a.orgId)).toHaveLength(1);
    expect(await incidentsOf(b.orgId)).toHaveLength(1);
  });

  it('resolved closes it; a flap goes on with it; later a new one, linked', async () => {
    const s = await setup();
    await openOrUpdateExternal(message(s.receiverId, 'k'));
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'k'))).toMatchObject({ action: 'resolved' });
    expect((await incidentsOf(s.orgId))[0]).toMatchObject({ status: 'resolved', resolved_by: null });
    expect(await openOrUpdateExternal(message(s.receiverId, 'k'))).toMatchObject({ action: 'reopened' });
    await openOrUpdateExternal(resolved(s.receiverId, 'k'));
    const later = message(s.receiverId, 'k', { receivedAt: new Date(Date.now() + 2 * 60 * MINUTE) });
    expect(await openOrUpdateExternal(later)).toMatchObject({ action: 'opened' });
    const [old, fresh] = await incidentsOf(s.orgId);
    expect(fresh.previous_incident_id).toBe(old.id);
  });

  it('an older message than the last one changes nothing', async () => {
    const s = await setup();
    const open = message(s.receiverId, 'k');
    await openOrUpdateExternal(open);
    await openOrUpdateExternal(resolved(s.receiverId, 'k'));
    expect(await openOrUpdateExternal(open)).toEqual({ action: 'ignored', reason: 'stale' });
    expect((await incidentsOf(s.orgId))[0].status).toBe('resolved');
  });

  it.each(['acknowledged', 'assigned', 'commented'])('only flags the resolution of an incident that is %s', async (how) => {
    const s = await setup();
    const opened = await openOrUpdateExternal(message(s.receiverId, 'k'));
    const id = (opened as { incidentId: string }).incidentId;
    if (how === 'acknowledged') await incidentsService.acknowledge(id, s.orgId, s.user.id);
    if (how === 'assigned') await incidentsService.update(id, s.orgId, { assigneeId: s.user.id }, s.user.id);
    if (how === 'commented') await incidentsService.addComment({ incidentId: id, organizationId: s.orgId, userId: s.user.id, comment: 'on it' });
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'k'))).toMatchObject({ action: 'flagged' });
    expect((await incidentsOf(s.orgId))[0].status).not.toBe('resolved');
    const events = await incidentsService.listSourceEvents(id, s.orgId);
    expect(events!.some((e) => e.summary.startsWith('The source reports it resolved'))).toBe(true);
  });

  it('a repeat does not undo an analyst closing it, something new does', async () => {
    const s = await setup();
    const opened = await openOrUpdateExternal(message(s.receiverId, 'k'));
    await incidentsService.update((opened as { incidentId: string }).incidentId, s.orgId, { status: 'resolved' }, s.user.id);
    expect(await openOrUpdateExternal(message(s.receiverId, 'k'))).toEqual({ action: 'ignored', reason: 'closed_by_analyst' });
    const newer = message(s.receiverId, 'k', { startedAt: new Date('2026-02-01T00:00:00Z') });
    expect(await openOrUpdateExternal(newer)).toMatchObject({ action: 'opened' });
    expect(await incidentsOf(s.orgId)).toHaveLength(2);
  });

  it('keeps a title and a severity set by hand', async () => {
    const s = await setup();
    const opened = await openOrUpdateExternal(message(s.receiverId, 'k'));
    const id = (opened as { incidentId: string }).incidentId;
    await incidentsService.update(id, s.orgId, { title: 'Mine', severity: 'low' }, s.user.id);
    await openOrUpdateExternal(message(s.receiverId, 'k', { severity: 'critical', title: 'Theirs' }));
    expect((await incidentsOf(s.orgId))[0]).toMatchObject({ title: 'Mine', severity: 'low' });
  });

  it('cannot be a false positive', async () => {
    const s = await setup();
    const opened = await openOrUpdateExternal(message(s.receiverId, 'k'));
    await expect(
      incidentsService.update((opened as { incidentId: string }).incidentId, s.orgId, { status: 'false_positive' }, s.user.id)
    ).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  it('gathers what is past 60 new incidents an hour in one that says how many', async () => {
    const s = await setup({ output: 'incidents', notify: true });
    for (let i = 0; i < NEW_INCIDENTS_PER_HOUR + 25; i++) await openOrUpdateExternal(message(s.receiverId, `k${i}`));
    const incidents = await incidentsOf(s.orgId);
    expect(incidents).toHaveLength(NEW_INCIDENTS_PER_HOUR + 1);
    const flood = incidents[NEW_INCIDENTS_PER_HOUR];
    expect(flood.title).toBe('25 alerts from Ops, grouped together');
    expect(flood.description).toContain(`- Alert k${NEW_INCIDENTS_PER_HOUR}`);
    expect(queued).toHaveBeenCalledTimes(NEW_INCIDENTS_PER_HOUR + 1);

    // A key in it stays there; it closes when all of them are resolved.
    expect(await openOrUpdateExternal(message(s.receiverId, `k${NEW_INCIDENTS_PER_HOUR}`))).toMatchObject({ collected: true });
    for (let i = NEW_INCIDENTS_PER_HOUR; i < NEW_INCIDENTS_PER_HOUR + 24; i++) {
      expect(await openOrUpdateExternal(resolved(s.receiverId, `k${i}`))).toMatchObject({ action: 'updated' });
    }
    const last = await openOrUpdateExternal(resolved(s.receiverId, `k${NEW_INCIDENTS_PER_HOUR + 24}`));
    expect(last).toMatchObject({ action: 'resolved', incidentId: flood.id });

    // Another receiver has its own allowance.
    const other = await s.receiver('Second');
    expect(await openOrUpdateExternal(message(other, 'fresh'))).toMatchObject({ collected: false });
  }, 60_000);

  it('goes on with the label of the incident of the same key, also in the one that collects a flood', async () => {
    const s = await setup();
    await openOrUpdateExternal(message(s.receiverId, 'k'));
    const [first] = await incidentsOf(s.orgId);
    await incidentsService.update(first.id, s.orgId, { tlp: 'RED' }, s.user.id);
    // The analyst set the label, so the source only flags it: the analyst closes it.
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'k'))).toMatchObject({ action: 'flagged' });
    await incidentsService.update(first.id, s.orgId, { status: 'resolved' }, s.user.id);
    const later = () => ({ receivedAt: new Date((clock += 2 * 60 * MINUTE)) });
    await openOrUpdateExternal(message(s.receiverId, 'k', later()));
    const second = (await incidentsOf(s.orgId)).find((i) => i.previous_incident_id === first.id)!;
    expect(second).toMatchObject({ tlp: 'RED' });
    const notes = await db.selectFrom('incident_history').select('metadata').where('incident_id', '=', second.id).where('action', '=', 'tlp_change').execute();
    expect(notes).toMatchObject([{ metadata: { reason: 'inherited', fromIncidentId: first.id } }]);

    // Past the hourly limit the same key goes into the incident that lists the titles.
    await openOrUpdateExternal({ ...resolved(s.receiverId, 'k'), ...later() });
    await db
      .insertInto('incidents')
      .values(
        Array.from({ length: NEW_INCIDENTS_PER_HOUR }, (_, i) => ({
          organization_id: s.orgId, project_id: s.project.id, receiver_id: s.receiverId, title: `Filler ${i}`,
          severity: 'low' as const, source: 'external' as const,
        }))
      )
      .execute();
    await openOrUpdateExternal(message(s.receiverId, 'other', later()));
    const flood = async () => (await incidentsOf(s.orgId)).find((i) => i.title.includes('grouped together'))!;
    expect((await flood()).tlp).toBeNull();
    await openOrUpdateExternal(message(s.receiverId, 'k', later()));
    expect(await flood()).toMatchObject({ tlp: 'RED', description: expect.stringContaining('- Alert k') });
    clock = Date.now();
  });

  it('many messages at once for one key open one incident', async () => {
    const s = await setup();
    await Promise.all(Array.from({ length: 20 }, () => openOrUpdateExternal(message(s.receiverId, 'k', { receivedAt: new Date() }))));
    expect(await incidentsOf(s.orgId)).toHaveLength(1);
  });

  it('notifies only when the receiver asks, once', async () => {
    const s = await setup({ output: 'incidents', notify: true });
    await openOrUpdateExternal(message(s.receiverId, 'k'));
    await openOrUpdateExternal(message(s.receiverId, 'k'));
    expect(queued).toHaveBeenCalledTimes(1);
    expect(queued.mock.calls[0][1]).toMatchObject({ external: true, title: 'Alert k', organizationId: s.orgId });
  });

  it('is not part of the security totals', async () => {
    const s = await setup();
    await openOrUpdateExternal(message(s.receiverId, 'k', { severity: 'critical' }));
    const summary = await db
      .selectFrom('incidents')
      .select('id')
      .where('organization_id', '=', s.orgId)
      .where('source', 'in', ['sigma', 'manual'])
      .execute();
    expect(summary).toEqual([]);
  });

  it('goes with the receiver: the incident stays, the keys do not', async () => {
    const s = await setup();
    await openOrUpdateExternal(message(s.receiverId, 'k'));
    await receiversService.deleteReceiver(s.receiverId, s.project.id);
    expect(await incidentsOf(s.orgId)).toMatchObject([{ source: 'external', receiver_id: null }]);
    expect(await db.selectFrom('external_incidents').selectAll().where('organization_id', '=', s.orgId).execute()).toEqual([]);
    expect(await openOrUpdateExternal(resolved(s.receiverId, 'k'))).toEqual({ action: 'ignored', reason: 'receiver_gone' });
  });

  it('arrives through a receiver event, and the event can run twice', async () => {
    const s = await setup({ output: 'incidents' }, 'alertmanager');
    const eventId = await receiversService.recordEvent(s.receiverId, {
      status: 'firing',
      groupKey: 'g',
      commonLabels: { alertname: 'Down' },
      alerts: [{ status: 'firing', labels: { alertname: 'Down', severity: 'critical' }, annotations: {} }],
    });
    const job = { id: 'j', name: 'process', data: { eventId } } as never;
    await processReceiverEvent(job);
    await processReceiverEvent(job);
    expect(await incidentsOf(s.orgId)).toMatchObject([{ title: 'Down', severity: 'critical' }]);
    expect(await receiversService.getEventWithReceiver(eventId)).toMatchObject({ status: 'processed', error: null });
  });

  it('keeps hostile text harmless in mail and chat', async () => {
    const hostile = '<script>alert(1)</script> <!channel> @everyone [x](https://evil.example.org)';
    const mail = generateIncidentEmail({
      incidentId: crypto.randomUUID(),
      title: hostile,
      description: hostile,
      severity: 'high',
      affectedServices: [hostile],
      organizationName: 'Org',
      external: true,
    });
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).not.toContain('Security incident');

    const envelope = {
      id: 'e1',
      type: 'incident.created',
      occurredAt: new Date().toISOString(),
      organizationId: 'o',
      projectId: null,
      data: { title: hostile, message: hostile, severity: 'high' },
    };
    // Slack reads mentions in `text` and mrkdwn only; a plain_text header is shown as it is.
    const slack = slackFormatter.format(envelope) as { text: string; blocks: { type: string }[] };
    expect(slack.text).not.toContain('<!channel>');
    expect(JSON.stringify(slack.blocks.filter((b) => b.type !== 'header'))).not.toContain('<!channel>');
    const discord = JSON.stringify(discordFormatter.format(envelope));
    expect(discord).not.toContain('](https://evil.example.org)');
  });

  it('another organization sees none of it', async () => {
    const s = await setup();
    const opened = await openOrUpdateExternal(message(s.receiverId, 'k'));
    const other = await setup();
    expect(await incidentsService.getItem((opened as { incidentId: string }).incidentId, other.orgId)).toBeNull();
  });
});
