/** Incidents and detections while the events of a receiver drain in groups. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { receiversService } from '../../../modules/receivers/service.js';
import { ingestionService } from '../../../modules/ingestion/service.js';
import { StorageUnavailableError } from '../../../modules/ingestion/storage-write.js';
import { sweepReceiverEvents } from '../../../queue/jobs/receiver-event.js';
import { createTestContext } from '../../helpers/factories.js';

const message = (key: string, status: 'firing' | 'resolved') => ({
  status,
  groupKey: key,
  commonLabels: { alertname: key },
  alerts: [{ status, labels: { alertname: key, severity: 'high' }, annotations: {} }],
});

async function setup(output: 'incidents' | 'both') {
  const ctx = await createTestContext();
  const { id } = await receiversService.createReceiver({
    projectId: ctx.project.id,
    name: 'am',
    adapterType: 'alertmanager',
    incidentSettings: { output },
  });
  const send = async (...payloads: Record<string, unknown>[]) => {
    const ids: string[] = [];
    for (const payload of payloads) ids.push(await receiversService.recordEvent(id, payload));
    return ids;
  };
  const statuses = async () =>
    (await db.selectFrom('receiver_events').select('status').where('receiver_id', '=', id).execute()).map((e) => e.status);
  const incidents = () =>
    db.selectFrom('incidents').select(['title', 'status']).where('organization_id', '=', ctx.organization.id).orderBy('title').execute();
  // Past the time a job has before the sweep takes its event.
  const sweep = () => sweepReceiverEvents(Date.now() + 5 * 60_000);
  return { send, statuses, incidents, sweep };
}

describe('external incidents while receiver events drain', () => {
  afterEach(() => vi.restoreAllMocks());

  it('applies a group in the order the messages came', async () => {
    const s = await setup('incidents');
    await s.send(message('a', 'firing'), message('b', 'firing'), message('a', 'resolved'), message('b', 'resolved'), message('b', 'firing'));
    await s.sweep();
    expect(await s.incidents()).toEqual([
      { title: 'a', status: 'resolved' },
      { title: 'b', status: 'open' },
    ]);
    expect(await s.statuses()).toEqual(Array(5).fill('processed'));
  });

  it('opens the incident while the log storage is down, once', async () => {
    const s = await setup('both');
    await s.send(message('down', 'firing'));
    const broken = vi.spyOn(ingestionService, 'ingestLogs').mockRejectedValue(new StorageUnavailableError());
    await s.sweep();
    expect(await s.incidents()).toEqual([{ title: 'down', status: 'open' }]);
    expect(await s.statuses()).toEqual(['pending']);
    broken.mockRestore();
    await sweepReceiverEvents(Date.now() + 60 * 60_000);
    expect(await s.incidents()).toHaveLength(1);
    expect(await s.statuses()).toEqual(['processed']);
  });
});
