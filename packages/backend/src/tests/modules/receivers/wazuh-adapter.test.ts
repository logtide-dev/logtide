import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { wazuhAdapter, wazuhIdentity, wazuhSeverity } from '../../../modules/receivers/adapters/wazuh.js';
import type { AdapterReceiverInfo } from '../../../modules/receivers/adapters/types.js';

/** Alerts of a real Wazuh 4.14.12 manager and agent, keyed by rule id. */
const alerts = JSON.parse(
  readFileSync(new URL('../../fixtures/wazuh/alerts-4.14.json', import.meta.url), 'utf8')
) as Record<string, Record<string, any>>;

const receiver: AdapterReceiverInfo = {
  id: 'r-1',
  name: 'wazuh',
  adapterType: 'generic',
  fieldMapping: null,
  receivedAt: new Date('2026-12-22T09:00:00.000Z'),
};

function run(payload: Record<string, unknown>, options?: { minLevel?: number }) {
  const result = wazuhAdapter(payload, receiver, options);
  if (result.kind !== 'logs') throw new Error(`expected logs, got ${result.reason}`);
  // what logSchema asks; the package is not built where this file runs alone
  const [log] = result.logs;
  expect(Number.isNaN(Date.parse(log.time as string))).toBe(false);
  expect(log.service.length).toBeGreaterThan(0);
  expect(log.service.length).toBeLessThanOrEqual(100);
  expect(log.message.length).toBeGreaterThan(0);
  expect(['debug', 'info', 'warn', 'error', 'critical']).toContain(log.level);
  return { log: result.logs[0], meta: result.logs[0].metadata as any, detection: result.detections[0] };
}

describe('wazuhAdapter', () => {
  it('maps a brute force alert to a log and a detection', () => {
    const { log, meta, detection } = run(alerts['5763']);
    expect(log).toMatchObject({
      time: '2026-12-22T01:30:01.192Z',
      service: 'wazuh',
      level: 'warn',
      message: 'sshd: brute force trying to get access to the system. Authentication failed.',
    });
    expect(meta).toMatchObject({
      User: 'deploy',
      SourceIp: '203.0.113.11',
      SourcePort: '45198',
      hostname: 'web-01',
      receiver: { id: 'r-1', name: 'wazuh', adapter: 'wazuh' },
      wazuh: { rule: { id: '5763', level: 10 }, agent: { id: '001', name: 'web-01' } },
    });
    expect(meta.wazuh.full_log).toContain('Failed password for deploy');
    expect(detection).toEqual({
      externalRuleId: '5763',
      title: 'sshd: brute force trying to get access to the system. Authentication failed.',
      severity: 'medium',
      mitreTactics: ['credential-access'],
      mitreTechniques: ['T1110'],
      user: 'deploy',
      sourceIp: '203.0.113.11',
      host: 'web-01',
      occurredAt: '2026-12-22T01:30:01.192Z',
      logIndex: 0,
      fileIntegrity: false,
    });
  });

  it('marks file integrity alerts, and knows an alert posted again', () => {
    expect(run(alerts['550']).detection.fileIntegrity).toBe(true);
    expect(run(alerts['553']).detection.fileIntegrity).toBe(true);
    const alert = alerts['5763'];
    expect(wazuhIdentity(alert)).toBe(wazuhIdentity(structuredClone(alert)));
    expect(wazuhIdentity({ ...alert, id: 'other' })).not.toBe(wazuhIdentity(alert));
    expect(wazuhIdentity({ rule: {} })).toBeNull();
  });

  it('takes several tactics and sub techniques', () => {
    const { detection } = run(alerts['40112']);
    expect(detection.severity).toBe('high');
    expect(detection.mitreTactics).toEqual([
      'defense-evasion', 'persistence', 'privilege-escalation', 'initial-access', 'credential-access',
    ]);
    expect(run(alerts['5760'], { minLevel: 0 }).detection.mitreTechniques).toEqual(['T1110.001', 'T1021.004']);
  });

  it('reads the user of an attempt with an unknown account', () => {
    expect(run(alerts['5710'], { minLevel: 0 }).meta.User).toBe('mallory');
  });

  it('names web request fields as Sigma does', () => {
    const { meta, detection } = run(alerts['31103']);
    expect(meta).toMatchObject({
      'c-ip': '203.0.113.11',
      'cs-method': 'GET',
      'sc-status': '404',
      'cs-uri-stem': '/index.php',
      'cs-uri-query': 'id=1%20UNION%20SELECT%20username,password%20FROM%20users--',
    });
    expect(detection.mitreTechniques).toEqual(['T1190']);
    expect(detection.user).toBeNull();
  });

  it('names the changed file and does not take its owner for the actor', () => {
    const { meta, detection } = run(alerts['550']);
    expect(meta.TargetFilename).toBe('/srv/www/settings.php');
    expect(meta.wazuh.syscheck.diff).toContain('debug = true');
    expect(meta.User).toBeUndefined();
    expect(detection.host).toBe('web-01');
    expect(detection.sourceIp).toBeNull();
  });

  it('rates level 15 as critical', () => {
    const { log, detection } = run(alerts['40501']);
    expect(log.level).toBe('critical');
    expect(detection.severity).toBe('critical');
    expect(detection.mitreTechniques).toEqual(['T1068', 'T1136', 'T1203']);
  });

  it('takes every captured alert', () => {
    for (const alert of Object.values(alerts)) {
      const { log, detection } = run(alert, { minLevel: 0 });
      if (!alert.rule.groups.includes('sca')) expect(detection.externalRuleId).toBe(alert.rule.id);
      expect(log.time).toMatch(/^2026-12-22T/);
    }
  });

  it('keeps the log and makes no detection below the minimum level, 7 by default', () => {
    expect(run(alerts['31105']).detection).toBeUndefined();
    expect(run(alerts['31103']).detection).toBeDefined();
    expect(run(alerts['31103'], { minLevel: 8 }).detection).toBeUndefined();
    expect(run(alerts['31105'], { minLevel: 6 }).detection).toBeDefined();
    expect(run(alerts['31105'], { minLevel: Number.NaN }).detection).toBeUndefined();
  });

  it('keeps configuration assessment results as logs only', () => {
    const { log, detection } = run(alerts['19007'], { minLevel: 0 });
    expect(log.level).toBe('warn');
    expect(detection).toBeUndefined();
  });

  it('maps levels to severities', () => {
    const table = [[0, 'informational'], [3, 'informational'], [4, 'low'], [6, 'low'], [7, 'medium'],
      [11, 'medium'], [12, 'high'], [14, 'high'], [15, 'critical'], [16, 'critical']] as const;
    for (const [level, severity] of table) expect(wazuhSeverity(level)).toBe(severity);
  });

  it('uses the service of the receiver when it has one', () => {
    const result = wazuhAdapter(alerts['503'], { ...receiver, fieldMapping: { defaults: { service: 'siem' } } });
    expect(result.kind === 'logs' && result.logs[0].service).toBe('siem');
  });

  // Written after Wazuh's Windows event format, not captured: no Windows agent was run.
  it('names Windows event fields as Sigma does', () => {
    const { meta, detection } = run({
      timestamp: '2026-12-22T01:00:00.000+0100',
      rule: { id: '60122', level: 9, description: 'Logon failure' },
      agent: { id: '002', name: 'WIN01', ip: '10.0.0.9' },
      data: {
        win: {
          system: { eventID: '4625', channel: 'Security', computer: 'WIN01.acme.local' },
          eventdata: { targetUserName: 'mario', subjectUserName: '-', ipAddress: '198.51.100.7' },
        },
      },
    });
    expect(meta).toMatchObject({
      EventID: '4625',
      Channel: 'Security',
      Computer: 'WIN01.acme.local',
      TargetUserName: 'mario',
      IpAddress: '198.51.100.7',
      User: 'mario',
      SourceIp: '198.51.100.7',
      hostname: 'WIN01.acme.local',
    });
    expect(detection).toMatchObject({ user: 'mario', sourceIp: '198.51.100.7', occurredAt: '2026-12-22T00:00:00.000Z' });
  });

  it('takes the host of a line the manager received by syslog from the line', () => {
    const { detection } = run({
      rule: { id: '1', level: 7, description: 'x' },
      agent: { id: '000', name: 'wazuh-server' },
      predecoder: { hostname: 'fw-01' },
    });
    expect(detection.host).toBe('fw-01');
    expect(detection.occurredAt).toBe('2026-12-22T09:00:00.000Z');
  });

  it('skips what is not an alert', () => {
    for (const payload of [
      {}, { rule: null }, { rule: 'x' }, { rule: [] }, { rule: { id: '1' } }, { rule: { level: 7 } },
      { rule: { id: {}, level: 7 } }, { rule: { id: '1', level: 'high' } }, { rule: { id: '1', level: -1 } },
      { rule: { id: '1', level: 1e9 } }, { rule: { id: '', level: 7 } },
      { event_action: 'trigger', payload: { summary: 'x' } },
    ]) {
      expect(wazuhAdapter(payload as any, receiver).kind).toBe('skipped');
    }
  });

  it('never throws on hostile or broken fields', () => {
    const junk = [null, 0, true, 'x', [], [null], {}, { toString: 1 }, '\u0000', 'x'.repeat(100_000), 1e308];
    const keys = ['timestamp', 'agent', 'manager', 'data', 'syscheck', 'decoder', 'predecoder', 'full_log', 'location', 'id', 'previous_output'];
    for (const value of junk) {
      for (const key of keys) run({ rule: { id: '1', level: 7 }, [key]: value }, { minLevel: 0 });
      const { log, detection } = run({
        rule: { id: 5, level: '7', description: value, groups: value, mitre: { id: value, tactic: value } },
        data: { srcip: value, dstuser: value, url: value, win: { system: value, eventdata: value } },
      });
      expect(log.message.length).toBeLessThanOrEqual(1000);
      expect(JSON.stringify(detection)).not.toContain('\\u0000');
    }
    let deep: any = 'x';
    for (let i = 0; i < 5000; i++) deep = { a: deep };
    run({ rule: { id: '1', level: 7 }, data: deep, syscheck: deep }, { minLevel: 0 });
    const hostile = JSON.parse(
      '{"rule":{"id":"1","level":7},"data":{"__proto__":{"polluted":1},"win":{"eventdata":{"__proto__":"a","wazuh":"b"}}}}'
    );
    const { meta } = run(hostile);
    expect(({} as any).polluted).toBeUndefined();
    expect(meta.wazuh.rule.id).toBe('1');
  });

  it('bounds lists and long values', () => {
    const { meta, detection } = run({
      rule: { id: '1', level: 7, description: 'd'.repeat(5000), mitre: { id: Array(500).fill('T1110'), tactic: ['Impact', 'Impact', 7] } },
      full_log: 'x'.repeat(100_000),
      data: { dstuser: 'u'.repeat(1000), many: Array(10_000).fill('y') },
    });
    expect(detection.title).toHaveLength(500);
    expect(detection.mitreTechniques).toEqual(['T1110']);
    expect(detection.mitreTactics).toEqual(['impact']);
    expect(detection.user).toHaveLength(256);
    expect(meta.wazuh.full_log.length).toBeLessThanOrEqual(16_384);
    expect(meta.wazuh.data.many.length).toBeLessThanOrEqual(100);
  });
});
