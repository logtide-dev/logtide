/**
 * The whole path of a sign-in: ingestion, pipeline, queue, worker, incident,
 * notice. And what matching at ingestion costs.
 */
import { readFileSync } from 'node:fs';
import crypto from 'crypto';
import { performance } from 'node:perf_hooks';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { startQueueWorkers } from '../../../queue/connection.js';
import { incidentNotificationQueue, processIncidentNotification } from '../../../queue/jobs/incident-notification.js';
import { createSignInWorker } from '../../../queue/jobs/signin-detection.js';
import { ingestionService } from '../../../modules/ingestion/service.js';
import { PipelineExecutor } from '../../../modules/log-pipeline/pipeline-executor.js';
import { pipelineService } from '../../../modules/log-pipeline/service.js';
import { notificationChannelsService } from '../../../modules/notification-channels/service.js';
import { SIGN_IN_DEFINITIONS } from '../../../modules/siem/detectors/travel/definitions.js';
import { travelConfigSchema } from '../../../modules/siem/detectors/travel/config.js';
import { signInReader, type PlaceLookup, type SignInLog } from '../../../modules/siem/detectors/travel/signins.js';
import { forgetDetectors, queueSignIns } from '../../../modules/siem/detectors/trigger.js';
import { geoLite2Service } from '../../../modules/siem/geolite2-service.js';
import { webhookDispatcher } from '../../../modules/webhooks/index.js';
import { detectionsOf, incidentsOf, quietConsole, setup, type Setup } from './grouping/helpers.js';

const sshd = SIGN_IN_DEFINITIONS[0];
// Lines a real sshd wrote, as the Wazuh agent read them.
const fixture = readFileSync(new URL('../../fixtures/wazuh/alerts-4.14.json', import.meta.url), 'utf8');
const REAL = [...new Set([...fixture.matchAll(/"full_log": ?"([^"]*sshd-session[^"]*)"/g)].map((m) => m[1]))];
const ACCEPTED = REAL.find((line) => line.includes('Accepted password for deploy'))!;
const SOURCE_IP = '203.0.113.11';

const lookup: PlaceLookup = (ip) =>
  ip === SOURCE_IP
    ? { city: 'Milan', countryCode: 'IT', latitude: 45.46, longitude: 9.19, accuracy: 20 }
    : { city: 'Singapore', countryCode: 'SG', latitude: 1.35, longitude: 103.82, accuracy: 20 };

/** The same line in the forms it travels in. */
function forms(line: string): Record<string, string> {
  const [, time, host, pid, message] = /^(\S+) (\S+) sshd-session\[(\d+)\]: (.*)$/.exec(line)!;
  return {
    'as written': line,
    'bare message': message,
    'RFC 3164': `<38>Dec 22 01:30:18 ${host} sshd-session[${pid}]: ${message}`,
    'RFC 5424': `<38>1 ${time} ${host} sshd-session ${pid} - - ${message}`,
    'RFC 5424 with structured data': `<38>1 ${time} ${host} sshd-session ${pid} ID1 [origin ip="10.0.0.1"] ${message}`,
    'journald JSON': JSON.stringify({
      __REALTIME_TIMESTAMP: '1797903018000000',
      _HOSTNAME: host,
      _PID: pid,
      SYSLOG_IDENTIFIER: 'sshd-session',
      MESSAGE: message,
    }),
  };
}

async function judged(messages: string[]) {
  const logs = messages.map((message) => ({ id: crypto.randomUUID(), time: new Date(), message, metadata: {} }));
  const { logs: results } = await PipelineExecutor.executeBatch(logs, sshd.pipeline, {
    organizationId: crypto.randomUUID(),
    pipelineId: crypto.randomUUID(),
  });
  const read = signInReader([travelConfigSchema.shape.signIns.element.parse(sshd.source)], lookup);
  return read(
    logs.map((log, i) => ({
      id: log.id,
      service: 'sshd',
      level: 'info',
      message: log.message,
      metadata: results[i].merged,
      time: log.time as never,
    })),
  );
}

describe('real sshd lines through the ready pipeline and definition', () => {
  it('has the lines', () => {
    expect(REAL.length).toBeGreaterThanOrEqual(3);
    expect(ACCEPTED).toBeDefined();
  });

  it('reads the successful login in every form', async () => {
    const all = forms(ACCEPTED);
    const found = await judged(Object.values(all));
    Object.keys(all).forEach((form, i) => {
      expect(found[i], form).toMatchObject({ userKey: 'deploy', ip: SOURCE_IP, place: { city: 'Milan' } });
    });
  });

  it('takes no failed or unknown user line for a sign-in, in any form', async () => {
    const others = REAL.filter((line) => !line.includes('Accepted'));
    expect(others.length).toBeGreaterThanOrEqual(2);
    const messages = others.flatMap((line) => Object.values(forms(line)));
    expect((await judged(messages)).filter((r) => r !== null)).toEqual([]);
  });
});

describe('from ingestion to the notice', () => {
  let worker: ReturnType<typeof createSignInWorker>;
  beforeAll(async () => {
    worker = createSignInWorker();
    await startQueueWorkers();
  });
  afterAll(() => worker.close());
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  const fakePlaces = () =>
    vi.spyOn(geoLite2Service, 'lookup').mockImplementation((ip) => {
      const found = lookup(ip)!;
      return { ip, country: found.countryCode, timezone: null, subdivision: null, postalCode: null, ...found };
    });

  async function arrange(s: Setup, opensIncident: boolean) {
    await pipelineService.create({
      organizationId: s.orgId,
      projectId: s.projectId,
      name: 'sshd sign-ins',
      steps: sshd.pipeline,
    });
    const channel = await notificationChannelsService.createChannel(s.orgId, {
      name: 'SOC',
      type: 'webhook',
      config: { url: 'https://example.com/hook' },
    });
    await db
      .insertInto('detectors')
      .values({
        organization_id: s.orgId,
        type: 'impossible_travel',
        name: 'Travel',
        state: 'production',
        opens_incident: opensIncident,
        channel_ids: [channel.id],
        config: JSON.stringify(travelConfigSchema.parse({ signIns: [sshd.source] })),
      } as never)
      .execute();
    forgetDetectors();
    return channel;
  }

  const ingest = (s: Setup, ip: string, minutesAgo: number) =>
    ingestionService.ingestLogs(
      [
        {
          time: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
          service: 'sshd-session',
          level: 'info',
          message: ACCEPTED.replace(SOURCE_IP, ip),
        },
      ],
      s.projectId,
    );

  it('opens an incident on the channels of the detector and notifies them', async () => {
    fakePlaces();
    const queued = vi.spyOn(incidentNotificationQueue, 'add').mockResolvedValue({} as never);
    const s = await setup();
    const channel = await arrange(s, true);

    await ingest(s, SOURCE_IP, 10);
    await ingest(s, '81.2.69.2', 1);

    await vi.waitFor(() => expect(queued).toHaveBeenCalled(), { timeout: 20_000, interval: 200 });
    const [incident] = await incidentsOf(s.orgId);
    expect(incident).toMatchObject({ title: 'Impossible travel from 81.2.69.2', severity: 'high' });
    expect(await detectionsOf(s.orgId)).toHaveLength(1);
    const linked = await db
      .selectFrom('incident_channels')
      .select('channel_id')
      .where('incident_id', '=', incident.id)
      .execute();
    expect(linked).toEqual([{ channel_id: channel.id }]);

    const delivered = vi.spyOn(webhookDispatcher, 'enqueue').mockResolvedValue(undefined as never);
    const job = queued.mock.calls[0][1];
    expect(job).toMatchObject({ incidentId: incident.id, organizationId: s.orgId });
    await processIncidentNotification({ data: job } as never);
    expect(JSON.stringify(delivered.mock.calls)).toContain('https://example.com/hook');
  }, 30_000);

  it('only tells the channels when the detector opens no incident', async () => {
    fakePlaces();
    const sent = vi.spyOn(notificationChannelsService, 'sendToChannels').mockResolvedValue(new Map());
    const s = await setup();
    const channel = await arrange(s, false);

    await ingest(s, SOURCE_IP, 10);
    await ingest(s, '81.2.69.2', 1);

    await vi.waitFor(() => expect(sent).toHaveBeenCalled(), { timeout: 20_000, interval: 200 });
    expect(sent.mock.calls[0]).toMatchObject([[channel.id], s.orgId, { title: 'Impossible travel: user deploy' }]);
    expect(await incidentsOf(s.orgId)).toHaveLength(0);
  }, 30_000);
});

describe('cost of matching at ingestion, per 1,000 logs', () => {
  beforeEach(quietConsole);
  afterEach(() => vi.restoreAllMocks());

  const logs: SignInLog[] = Array.from({ length: 1000 }, (_, i) => ({
    id: crypto.randomUUID(),
    service: 'api',
    level: 'info',
    message: `GET /v1/orders/${i} 200 in 12ms for session 7f3c9a1e5b2d4c8f`,
    metadata: { http_status: 200, hostname: 'web-1', request: { path: `/v1/orders/${i}` } },
    time: new Date() as never,
  }));

  async function measure(projectId: string) {
    const build = vi.fn(() => logs);
    forgetDetectors();
    const coldStart = performance.now();
    await queueSignIns(projectId, build);
    const cold = performance.now() - coldStart;
    const start = performance.now();
    for (let i = 0; i < 50; i++) await queueSignIns(projectId, build);
    return { cold, warm: (performance.now() - start) / 50, built: build.mock.calls.length };
  }

  it('builds nothing without a detector, and stays small with 1 and 20', async () => {
    const results: string[] = [];
    for (const count of [0, 1, 20]) {
      const s = await setup();
      for (let i = 0; i < count; i++) {
        // Distinct searches: the worst case, shared ones are matched once.
        const source = { ...sshd.source, query: `"Accepted" ssh_ip:* service:sshd-${i}` };
        await db
          .insertInto('detectors')
          .values({
            organization_id: s.orgId,
            type: 'impossible_travel',
            name: `Travel ${i}`,
            state: 'test',
            config: JSON.stringify(travelConfigSchema.parse({ signIns: [source] })),
          } as never)
          .execute();
      }
      const { cold, warm, built } = await measure(s.projectId);
      expect(built).toBe(count === 0 ? 0 : 51);
      results.push(`${count} detectors: ${warm.toFixed(3)} ms (first batch ${cold.toFixed(1)} ms)`);
    }
    process.stdout.write(`\nCOST per 1,000 logs: ${results.join('; ')}\n`);
  }, 60_000);
});
