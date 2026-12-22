/**
 * The incident templates. The fixtures are messages sent by Alertmanager 0.35
 * and Grafana 13.4 (containers with made up alerts).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getAdapter, type AdapterReceiverInfo } from '../../../modules/receivers/adapters/index.js';

const sample = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../fixtures/receivers/${name}.json`, import.meta.url), 'utf8'));

const receivedAt = new Date('2026-12-22T02:00:00.000Z');
const receiver = (adapterType: 'grafana' | 'alertmanager' | 'generic', extra: Partial<AdapterReceiverInfo> = {}) => ({
  id: 'r1',
  name: 'Ops',
  adapterType,
  fieldMapping: null,
  incidentSettings: { output: 'both' as const },
  receivedAt,
  ...extra,
});

function run(adapterType: 'grafana' | 'alertmanager' | 'generic', payload: object, extra: Partial<AdapterReceiverInfo> = {}) {
  const result = getAdapter(adapterType)(payload as Record<string, unknown>, receiver(adapterType, extra));
  if (result.kind !== 'logs') throw new Error(result.reason);
  return result;
}

describe('alertmanager', () => {
  it('reads a group as one incident and each alert as a log', () => {
    const result = run('alertmanager', sample('alertmanager-firing'));
    expect(result.incidents).toEqual([
      {
        key: '{}:{alertname="HighCPU"}',
        status: 'open',
        severity: 'critical',
        title: 'HighCPU',
        description: expect.stringContaining('2 alerts firing: web-1.example.org:9100, web-2.example.org:9100.'),
        entity: { type: 'service', value: 'node' },
        link: 'http://prometheus.example.org:9090/graph?g0.expr=up',
        startedAt: new Date('2026-12-22T01:38:12.646Z'),
        occurredAt: new Date('2026-12-22T01:38:12.646Z'),
      },
    ]);
    expect(result.logs.map((l) => [l.level, l.service, l.message])).toEqual([
      ['critical', 'node', 'Firing: HighCPU: CPU above 90% on web-1'],
      ['warn', 'node', 'Firing: HighCPU: CPU above 90% on web-2'],
    ]);
  });

  it('says the same key when the group is resolved', () => {
    const result = run('alertmanager', sample('alertmanager-resolved'));
    expect(result.incidents![0]).toMatchObject({
      key: '{}:{alertname="HighCPU"}',
      status: 'resolved',
      title: 'HighCPU',
      occurredAt: new Date('2026-12-22T01:38:24Z'),
    });
    expect(result.logs.every((l) => l.level === 'info')).toBe(true);
  });
});

describe('grafana', () => {
  it('reads the summary, the severity, the host and the link of the rule', () => {
    expect(run('grafana', sample('grafana-firing')).incidents![0]).toMatchObject({
      key: '{}:{alertname="DiskAlmostFull", grafana_folder="Demo"}',
      status: 'open',
      severity: 'high',
      title: 'Disk almost full on db-1',
      entity: { type: 'host', value: 'db-1.example.org' },
      link: 'http://localhost:3000/alerting/grafana/demo-rule/view?orgId=1',
    });
    expect(run('grafana', sample('grafana-resolved')).incidents![0]).toMatchObject({ status: 'resolved' });
  });

  it('keeps only what the receiver asks for', () => {
    const only = run('grafana', sample('grafana-firing'), { incidentSettings: { output: 'incidents' } });
    expect([only.logs.length, only.incidents?.length]).toEqual([0, 1]);
    const logs = run('grafana', sample('grafana-firing'), { incidentSettings: null });
    expect([logs.logs.length, logs.incidents]).toEqual([1, undefined]);
  });

  it('skips what is not a webhook of alerts', () => {
    expect(getAdapter('grafana')({ hello: 1 }, receiver('grafana'))).toMatchObject({ kind: 'skipped' });
  });

  it('treats every string as hostile', () => {
    const payload = sample('grafana-firing');
    payload.commonAnnotations.summary = `<img src=x onerror=alert(1)> [click](javascript:alert(1))\r\nBcc: a@b.c\u202e\u0000 ${'A'.repeat(5000)}`;
    payload.alerts[0].generatorURL = 'javascript:alert(1)';
    payload.externalURL = 'data:text/html,<script>';
    payload.groupKey = 'k'.repeat(5000);
    const [incident] = run('grafana', payload).incidents!;
    // eslint-disable-next-line no-control-regex
    expect(incident.title).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(incident.title.length).toBeLessThanOrEqual(300);
    expect(incident.link).toBeUndefined();
    expect(incident.key).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('takes a link with credentials without them', () => {
    const payload = sample('grafana-firing');
    payload.alerts[0].generatorURL = 'https://admin:secret@grafana.example.org/a b';
    expect(run('grafana', payload).incidents![0].link).toBe('https://grafana.example.org/a%20b');
  });
});

describe('generic', () => {
  const mapping = { title: 'alert.name', key: 'alert.id', status: 'alert.state', severity: 'alert.level', entity: 'alert.host', link: 'alert.url' };
  const settings = { incidentSettings: { output: 'both' as const, mapping: { ...mapping, severityMap: { P1: 'critical' as const } } } };

  it('reads the mapped fields', () => {
    const payload = { alert: { name: 'Backup failed', id: 42, state: 'OK', level: 'p1', host: 'nas', url: 'https://nas.example.org/1' } };
    const result = run('generic', payload, settings);
    expect(result.logs).toHaveLength(1);
    expect(result.incidents![0]).toMatchObject({
      key: '42', status: 'resolved', severity: 'critical', title: 'Backup failed',
      entity: { type: 'host', value: 'nas' }, link: 'https://nas.example.org/1',
    });
  });

  it('says what is missing when it only opens incidents, and keeps the log otherwise', () => {
    expect(getAdapter('generic')({ a: 1 }, receiver('generic', { incidentSettings: { output: 'incidents', mapping } }))).toEqual({
      kind: 'skipped',
      reason: 'no title at "alert.name"',
    });
    expect(run('generic', { a: 1 }, settings).logs).toHaveLength(1);
  });

  it('without settings is what it was', () => {
    const result = run('generic', { alert: { name: 'x', id: 1 } }, { incidentSettings: undefined });
    expect(result.incidents).toBeUndefined();
    expect(result.logs).toHaveLength(1);
  });
});
