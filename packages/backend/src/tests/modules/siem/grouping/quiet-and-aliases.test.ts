/**
 * Where grouping by attacker meets quiet rules, logsource mappings, field
 * aliases, overrides and exceptions. The real engine runs in every test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import crypto from 'crypto';
import type { SigmaLevel } from '@logtide/shared';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('../../../../queue/connection.js', () => ({
  createQueue: vi.fn((name: string) => ({ add: (job: string, data: unknown, opts: unknown) => add(name, job, data, opts) })),
  getConnection: () => null,
}));
vi.mock('../../../../config/index.js', async (orig) => ({
  ...((await orig()) as object),
  isSmtpConfigured: () => true,
}));

import { db } from '../../../../database/index.js';
import { SiemService } from '../../../../modules/siem/service.js';
import { createFromDetections } from '../../../../modules/siem/incident-actions.js';
import { recoverPending } from '../../../../modules/siem/grouping/recover.js';
import { createMappings, setAlias } from '../../../../modules/sigma/logsource/mapping-service.js';
import { previewMappingImpact } from '../../../../modules/sigma/logsource/impact.js';
import { loadPreviewContexts, loadPreviewResolvers, loadPreviewTarget, previewRule } from '../../../../modules/sigma/preview-service.js';
import { sigmaExceptionsService } from '../../../../modules/sigma/exceptions-service.js';
import { processSigmaDetection } from '../../../../queue/jobs/sigma-detection.js';
import { processIncidentAutoGrouping } from '../../../../queue/jobs/incident-autogrouping.js';
import { createTestLog, createTestSigmaRule } from '../../../helpers/factories.js';
import { detectionsOf, HOUR, incidentsOf, invariants, liveKeyRows, MINUTE, quietConsole, setup, times, type Setup } from './helpers.js';

const IP = '81.2.69.160';
const LATER = () => new Date(Date.now() + 10 * MINUTE);

interface TestLog { word: string; metadata?: Record<string, unknown>; service?: string }

const logOf = ({ word, metadata = {}, service = 'api' }: TestLog) => ({
  id: crypto.randomUUID(), service, level: 'error', message: `saw ${word}`, metadata, time: new Date(),
});

function run(s: Setup, logs: ReturnType<typeof logOf>[], job: Record<string, unknown> = {}) {
  return processSigmaDetection({
    ...job,
    data: { logs, organizationId: s.orgId, projectId: s.projectId, ...(job.data as object) },
  });
}
const see = (s: Setup, ...logs: TestLog[]) => run(s, logs.map(logOf));

/** A rule that looks for a word in the message. */
const wordRule = (s: Setup, word: string, level: SigmaLevel, extra: object = {}) =>
  createTestSigmaRule({
    organizationId: s.orgId, projectId: null as never, level, title: word, logsource: {},
    detection: { selection: { 'message|contains': word }, condition: 'selection' }, ...extra,
  });

const quieten = (ruleId: string, until: Date | null) =>
  db.updateTable('sigma_rules').set({ quiet_until: until }).where('id', '=', ruleId).execute();
const inAnHour = () => new Date(Date.now() + HOUR);
const sent = (queue: string) => add.mock.calls.filter(([name]) => name === queue).map(([, , data]) => data as any);
const mapNginx = (s: Setup, quietHours = 0) =>
  createMappings({ organizationId: s.orgId, servicePattern: 'nginx*', targets: [{ category: 'webserver' }], quietHours, userId: s.user.id });
const primaries = async (s: Setup) => (await detectionsOf(s.orgId)).map((d) => `${d.primary_entity_type}:${d.primary_entity_value}`);

beforeEach(() => {
  quietConsole();
  add.mockReset().mockResolvedValue({});
});
afterEach(() => vi.restoreAllMocks());

describe('quiet detections and incidents', () => {
  it('are recorded for good: not grouped, not recovered, not told', async () => {
    const s = await setup();
    const rule = await wordRule(s, 'boom', 'critical');
    await quieten(rule.id, inAnHour());
    await see(s, ...times(6, (i) => ({ word: 'boom', metadata: { client_ip: `81.2.69.${i}` } })));
    await quieten(rule.id, null);
    expect(await recoverPending(LATER())).toBe(0);
    await processIncidentAutoGrouping({});

    const detections = await detectionsOf(s.orgId);
    expect(detections).toHaveLength(6);
    expect(detections.every((d) => d.grouping_state === 'apart' && d.grouping_key === null && d.incident_id === null)).toBe(true);
    // The entities stay known, for the analyst and for whatever scores them.
    expect(detections.every((d) => d.primary_entity_type === 'ip')).toBe(true);
    expect(await incidentsOf(s.orgId)).toEqual([]);
    expect(add).not.toHaveBeenCalled();
  });

  it('do not count as the second rule, nor towards a number', async () => {
    const s = await setup();
    const from = { client_ip: IP };
    const quiet = await wordRule(s, 'quiet', 'high');
    await wordRule(s, 'loud', 'high');
    await quieten(quiet.id, inAnHour());
    await see(s, ...times(5, () => ({ word: 'quiet', metadata: from })));
    await see(s, { word: 'loud', metadata: from });
    await see(s, { word: 'loud', metadata: from });
    expect(await incidentsOf(s.orgId)).toEqual([]);

    await see(s, { word: 'loud', metadata: from });
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3]);
    // Nor do they join the open incident of the same attacker.
    await see(s, { word: 'quiet', metadata: from });
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([3]);
    expect(await invariants(s.orgId, 9)).toEqual([]);
  });

  it('neither start a campaign nor are collected by one', async () => {
    const s = await setup();
    const rule = await wordRule(s, 'boom', 'high');
    const from = (i: number) => ({ word: 'boom', metadata: { client_ip: `81.2.69.${i}` } });
    await quieten(rule.id, inAnHour());
    await see(s, ...times(4, from));
    await quieten(rule.id, null);
    for (let i = 10; i < 14; i++) await see(s, from(i));
    expect(await incidentsOf(s.orgId)).toEqual([]);

    await see(s, from(14));
    const [campaign] = await incidentsOf(s.orgId);
    expect(campaign).toMatchObject({ title: 'boom from many addresses', detection_count: 5 });
    await quieten(rule.id, inAnHour());
    await see(s, from(15));
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([5]);
    expect(await invariants(s.orgId, 10)).toEqual([]);
  });

  it('are not linked through a trace', async () => {
    const s = await setup();
    await wordRule(s, 'loud', 'critical');
    const quiet = await wordRule(s, 'quiet', 'low');
    await quieten(quiet.id, inAnHour());
    const traced = (log: TestLog) => ({ ...logOf(log), trace_id: 'a'.repeat(32) });
    await run(s, [traced({ word: 'loud', metadata: { client_ip: IP } })]);
    await run(s, [traced({ word: 'quiet', metadata: { user: 'bob' } })]);
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([1]);
  });

  it('go into an incident only when an analyst puts them there, and the next ones still do not', async () => {
    const s = await setup();
    const rule = await wordRule(s, 'boom', 'high');
    await quieten(rule.id, inAnHour());
    await see(s, { word: 'boom', metadata: { client_ip: IP } }, { word: 'boom', metadata: { client_ip: IP } });
    const ids = (await detectionsOf(s.orgId)).map((d) => d.id);
    const id = await createFromDetections({ organizationId: s.orgId, detectionIds: ids }, { userId: s.user.id });
    expect((await liveKeyRows(s.orgId)).map((k) => k.grouping_key)).toEqual([`ip:${IP}`]);

    await see(s, { word: 'boom', metadata: { client_ip: IP } });
    expect((await incidentsOf(s.orgId)).map((i) => [i.id, i.detection_count])).toEqual([[id, 2]]);
    await quieten(rule.id, null);
    await see(s, { word: 'boom', metadata: { client_ip: IP } });
    expect((await incidentsOf(s.orgId)).map((i) => [i.id, i.detection_count])).toEqual([[id, 3]]);
    expect(await invariants(s.orgId, 4)).toEqual([]);
  });

  it('of one batch: only what the new mapping finds is quiet', async () => {
    const s = await setup();
    await mapNginx(s, 24);
    await wordRule(s, 'loud', 'critical');
    await createTestSigmaRule({
      organizationId: s.orgId, level: 'critical', title: 'mapped', logsource: { category: 'webserver' },
      detection: { selection: { 'cs-user-agent|contains': 'sqlmap' }, condition: 'selection' },
    });
    await see(s, { word: 'loud', service: 'nginx', metadata: { client_ip: IP, user_agent: 'sqlmap/1.7' } });
    const detections = await detectionsOf(s.orgId);
    expect(Object.fromEntries(detections.map((d) => [d.rule_title, d.grouping_state]))).toEqual({ loud: 'grouped', mapped: 'apart' });
    expect((await incidentsOf(s.orgId)).map((i) => i.detection_count)).toEqual([1]);
  });

  it('stored one by one keep out too', async () => {
    const s = await setup();
    const rule = await s.rule('critical');
    await new SiemService(db).createDetectionEvent({
      organizationId: s.orgId, projectId: s.projectId, sigmaRuleId: rule.id, logId: crypto.randomUUID(), severity: 'critical',
      ruleTitle: 'x', service: 'api', logLevel: 'error', logMessage: `from ${IP}`, groupingState: 'apart',
    });
    expect(await recoverPending(LATER())).toBe(0);
    expect((await detectionsOf(s.orgId))[0]).toMatchObject({ grouping_state: 'apart', grouping_key: null, primary_entity_value: IP });
  });
});

describe('the job run again', () => {
  const failOnce = () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(db, 'transaction').mockImplementationOnce(() => { throw new Error('database is starting up'); });
  };
  const ruleRow = (id: string) => db.selectFrom('sigma_rules').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

  it('counts rule errors and exception hits once, and keeps quiet and aliased fields', async () => {
    const s = await setup();
    await mapNginx(s, 24);
    const broken = await wordRule(s, 'x', 'high', { detection: { selection: { a: 'b' }, condition: 'selection and (' } });
    const excepted = await wordRule(s, 'saw', 'high');
    const exception = await sigmaExceptionsService.create({
      organizationId: s.orgId, ruleId: excepted.id, userId: s.user.id,
      conditions: [{ field: 'service', operator: 'equals', values: ['nginx'] }],
    });
    await createTestSigmaRule({
      organizationId: s.orgId, level: 'critical', title: 'mapped', logsource: { category: 'webserver' },
      detection: { selection: { 'cs-user-agent|contains': 'sqlmap' }, condition: 'selection' },
    });
    const logs = times(3, () => logOf({ word: 'it', service: 'nginx', metadata: { client_ip: IP, user_agent: 'sqlmap/1.7' } }));
    const hits = async () =>
      Number((await db.selectFrom('sigma_rule_exceptions').select('hit_count').where('id', '=', exception.id).executeTakeFirstOrThrow()).hit_count);

    failOnce();
    await run(s, logs, { id: '7', timestamp: Date.now() });
    expect(await detectionsOf(s.orgId)).toEqual([]);
    expect(Number((await ruleRow(broken.id)).eval_error_count)).toBe(0);
    expect(await hits()).toBe(0);

    const [again] = sent('sigma-detection');
    await run(s, logs, { id: '99', timestamp: Date.now(), data: { retry: again.retry } });
    expect(Number((await ruleRow(broken.id)).eval_error_count)).toBe(3);
    expect(await hits()).toBe(3);
    const detections = await detectionsOf(s.orgId);
    expect(detections).toHaveLength(3);
    expect(detections.every((d) => d.grouping_state === 'apart' && d.grouping_key === null)).toBe(true);
    expect(detections[0].matched_fields).toEqual({ 'cs-user-agent': 'sqlmap/1.7' });
    expect(await incidentsOf(s.orgId)).toEqual([]);
  });

  it('counts the errors also when nothing matched', async () => {
    const s = await setup();
    const broken = await wordRule(s, 'x', 'high', { detection: { selection: { a: 'b' }, condition: 'selection and (' } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await see(s, { word: 'y' }, { word: 'z' });
    expect(Number((await ruleRow(broken.id)).eval_error_count)).toBe(2);
  });

  it('a detection stored as quiet stays so when the period ends before the second run', async () => {
    const s = await setup();
    const rule = await wordRule(s, 'boom', 'critical');
    await quieten(rule.id, inAnHour());
    const logs = [logOf({ word: 'boom', metadata: { client_ip: IP } })];
    const job = { id: '7', timestamp: Date.now() };
    await run(s, logs, job);
    await quieten(rule.id, null);
    await run(s, logs, job);
    expect(await detectionsOf(s.orgId)).toHaveLength(1);
    expect(await incidentsOf(s.orgId)).toEqual([]);
    expect(add).not.toHaveBeenCalled();
  });
});

describe('the attacker, read through the field aliases', () => {
  it('two rules on an aliased address are one incident, without the alias they are not', async () => {
    const s = await setup();
    await mapNginx(s);
    await setAlias({ organizationId: s.orgId, field: 'c-ip', aliases: ['edge.visitor'], quietHours: 0, userId: s.user.id });
    await wordRule(s, 'one', 'high');
    await wordRule(s, 'two', 'high');
    // client_ip is the load balancer here: the organization says who the client is.
    const metadata = { edge: { visitor: IP }, client_ip: '9.9.9.9' };
    await see(s, { word: 'one', service: 'nginx', metadata }, { word: 'two', service: 'nginx', metadata });
    expect(await primaries(s)).toEqual([`ip:${IP}`, `ip:${IP}`]);
    expect((await incidentsOf(s.orgId)).map((i) => i.title)).toEqual([`Suspicious activity from ${IP}`]);
    // A service nobody mapped is read as before.
    await see(s, { word: 'one', service: 'other', metadata });
    expect((await primaries(s)).filter((p) => p === 'ip:9.9.9.9')).toHaveLength(1);
  });

  it('users and shipper objects count too, and proxies still do not', async () => {
    const s = await setup();
    await mapNginx(s);
    await createMappings({ organizationId: s.orgId, servicePattern: 'win', targets: [{ service: 'sysmon' }], quietHours: 0, userId: s.user.id });
    await db.updateTable('organizations').set({ siem_proxy_ips: ['9.9.9.9'] }).where('id', '=', s.orgId).execute();
    await wordRule(s, 'boom', 'low');
    const seen = async (log: Omit<TestLog, 'word'>) => {
      await db.deleteFrom('detection_events').where('organization_id', '=', s.orgId).execute();
      await see(s, { word: 'boom', ...log });
      return (await primaries(s))[0];
    };
    expect(await seen({ service: 'nginx', metadata: { remote_user: 'Bob' } })).toBe('user:bob');
    expect(await seen({ service: 'nginx', metadata: { client_ip: '9.9.9.9', remote_user: 'Bob' } })).toBe('user:bob');
    expect(await seen({ service: 'win', metadata: { winlog: { event_data: { IpAddress: IP } } } })).toBe(`ip:${IP}`);
    // The Host header is what the client asked for, not a machine of ours.
    expect(await seen({ service: 'nginx', metadata: { http_host: 'shop.example' } })).toBe('service:nginx');
  });

  it('an alias in its quiet period moves no loud detection to another incident', async () => {
    const s = await setup();
    await mapNginx(s);
    await setAlias({ organizationId: s.orgId, field: 'c-ip', aliases: ['client_ip', 'visitor'], quietHours: 24, userId: s.user.id });
    await wordRule(s, 'one', 'high');
    await wordRule(s, 'two', 'high');
    const byIp = await createTestSigmaRule({
      organizationId: s.orgId, level: 'critical', title: 'by ip', logsource: { category: 'webserver' },
      detection: { selection: { 'c-ip': IP }, condition: 'selection' },
    });
    const metadata = { visitor: IP };
    await see(s, { word: 'one', service: 'nginx', metadata }, { word: 'two', service: 'nginx', metadata });
    expect(await incidentsOf(s.orgId)).toEqual([]);
    const of = (d: { sigma_rule_id: string }) => d.sigma_rule_id === byIp.id;
    const detections = await detectionsOf(s.orgId);
    // The rule found it through the alias, so its detection names the same address.
    expect(detections.filter(of).map((d) => [d.primary_entity_value, d.grouping_state])).toEqual([[IP, 'apart'], [IP, 'apart']]);
    expect(detections.filter((d) => !of(d)).map((d) => d.primary_entity_type)).toEqual(['service', 'service']);

    await db.updateTable('sigma_field_aliases').set({ quiet_until: null, quiet_aliases: [] }).where('organization_id', '=', s.orgId).execute();
    await see(s, { word: 'one', service: 'nginx', metadata });
    const [incident] = await incidentsOf(s.orgId);
    expect(incident).toMatchObject({ title: `Suspicious activity from ${IP}`, detection_count: 2 });
  });

  it("another organization's aliases change nothing", async () => {
    const [s, other] = [await setup(), await setup()];
    await mapNginx(other);
    await setAlias({ organizationId: other.orgId, field: 'c-ip', aliases: ['visitor'], quietHours: 0, userId: other.user.id });
    await wordRule(s, 'boom', 'critical');
    await see(s, { word: 'boom', service: 'nginx', metadata: { visitor: IP } });
    expect(await primaries(s)).toEqual(['service:nginx']);
  });
});

describe('exceptions, previews and overrides', () => {
  async function exceptedAddress() {
    const s = await setup();
    const rule = await createTestSigmaRule({
      organizationId: s.orgId, level: 'critical', title: 'agent', logsource: { category: 'webserver' },
      detection: { selection: { 'cs-user-agent|contains': 'sqlmap' }, condition: 'selection' },
    });
    await setAlias({ organizationId: s.orgId, field: 'c-ip', aliases: ['visitor'], quietHours: 0, userId: s.user.id });
    await sigmaExceptionsService.create({
      organizationId: s.orgId, ruleId: rule.id, userId: s.user.id,
      conditions: [{ field: 'entity.ip', operator: 'cidr', values: ['81.2.69.0/24'] }],
    });
    // Our scanner, and somebody else.
    const logs = [IP, '5.5.5.5'].map((visitor) => ({ user_agent: 'sqlmap/1.7', visitor }));
    return { s, rule, logs };
  }

  it('the mapping preview says on how many logs a rule gave up', async () => {
    const { s } = await exceptedAddress();
    await createTestSigmaRule({
      organizationId: s.orgId, title: 'costly', logsource: { category: 'webserver' },
      detection: { selection: { 'tags|contains': times(19_000, (i: number) => `zz${i}`) }, condition: 'selection' },
    });
    const tags = Array.from({ length: 1_000 }, (_, i) => `t${i}`);
    await createTestLog({ projectId: s.projectId, service: 'nginx', metadata: { tags }, time: new Date(Date.now() - MINUTE) });
    const impact = await previewMappingImpact({ organizationId: s.orgId, servicePattern: 'nginx*', targets: [{ category: 'webserver' }] });
    expect(impact).toMatchObject({ sampleLogs: 1, notEvaluated: 1 });
    expect(impact.evaluationError).toContain('costly: ');
    expect(impact.evaluationError).toContain('too many comparisons');
  });

  it('an exception on an address sees it under its alias, in the job, the rule preview and the mapping preview', async () => {
    const { s, rule, logs } = await exceptedAddress();
    for (const metadata of logs) await createTestLog({ projectId: s.projectId, service: 'nginx', metadata, time: new Date(Date.now() - MINUTE) });
    const impact = await previewMappingImpact({ organizationId: s.orgId, servicePattern: 'nginx*', targets: [{ category: 'webserver' }] });
    expect(impact).toMatchObject({ sampleLogs: 2, detections: 1 });

    await mapNginx(s);
    const target = (await loadPreviewTarget(rule.id, s.orgId))!;
    const preview = await previewRule({
      organizationId: s.orgId, rule: target.rule, projectIds: [s.projectId], range: '24h',
      resolvers: await loadPreviewResolvers(s.orgId, [s.projectId]),
      contexts: await loadPreviewContexts(s.orgId, [s.projectId]),
      exceptions: (await sigmaExceptionsService.loadActiveForRules(s.orgId, [rule.id], new Date())).get(rule.id)!,
    });
    expect(preview).toMatchObject({ matches: 1, suppressed: 1 });

    await see(s, ...logs.map((metadata) => ({ word: 'x', service: 'nginx', metadata })));
    expect(await primaries(s)).toEqual(['ip:5.5.5.5']);
  });

  it('an exception can name a taxonomy field the rule does not look at', async () => {
    const s = await setup();
    await mapNginx(s);
    const rule = await wordRule(s, 'boom', 'critical');
    await sigmaExceptionsService.create({
      organizationId: s.orgId, ruleId: rule.id, userId: s.user.id,
      conditions: [{ field: 'c-ip', operator: 'equals', values: [IP] }],
    });
    await see(s, ...[IP, '5.5.5.5'].map((client_ip) => ({ word: 'boom', service: 'nginx', metadata: { client_ip } })));
    expect(await primaries(s)).toEqual(['ip:5.5.5.5']);
  });

  it('the severity an organization chose decides whether an incident opens', async () => {
    const s = await setup();
    const [raised, lowered] = [await wordRule(s, 'raised', 'medium'), await wordRule(s, 'lowered', 'critical')];
    for (const [rule, level] of [[raised, 'critical'], [lowered, 'low']] as const) {
      await db.insertInto('sigma_rule_overrides').values({ sigma_rule_id: rule.id, organization_id: s.orgId, level }).execute();
    }
    await see(s, ...times(5, (i) => ({ word: 'lowered', metadata: { client_ip: `5.5.5.${i}` } })));
    expect(await incidentsOf(s.orgId)).toEqual([]);
    await see(s, { word: 'raised', metadata: { client_ip: IP } });
    expect((await incidentsOf(s.orgId)).map((i) => i.severity)).toEqual(['critical']);
  });

  it('the addresses of a rule, or of its override, hear of it also when the incident told the others', async () => {
    const s = await setup();
    const from = { client_ip: IP };
    const [own, tuned, silent, quiet] = [
      await wordRule(s, 'own', 'critical', { emailRecipients: ['rule@example.com'] }),
      await wordRule(s, 'tuned', 'critical', { emailRecipients: ['rule@example.com'] }),
      await wordRule(s, 'silent', 'critical', { emailRecipients: ['rule@example.com'] }),
      await wordRule(s, 'quiet', 'critical', { emailRecipients: ['rule@example.com'] }),
    ];
    for (const [rule, email_recipients] of [[tuned, ['soc@example.com']], [silent, []]] as const) {
      await db.insertInto('sigma_rule_overrides').values({ sigma_rule_id: rule.id, organization_id: s.orgId, email_recipients: [...email_recipients] }).execute();
    }
    await quieten(quiet.id, inAnHour());
    await see(s, ...['own', 'tuned', 'silent', 'quiet'].map((word) => ({ word, metadata: from })));
    expect(sent('incident-notifications')).toHaveLength(1);
    const notices = new Map(sent('alert-notifications').map((n) => [n.rule_id, n]));
    expect([...notices.keys()].sort()).toEqual([own.id, tuned.id].sort());
    expect(notices.get(own.id)).toMatchObject({ email_recipients: ['rule@example.com'], own_recipients_only: true });
    expect(notices.get(tuned.id)).toMatchObject({ email_recipients: ['soc@example.com'], own_recipients_only: true });
  });

  it('without an incident they are told together with the defaults', async () => {
    const s = await setup();
    const rule = await wordRule(s, 'boom', 'low', { emailRecipients: ['rule@example.com'] });
    await see(s, { word: 'boom', metadata: { client_ip: IP } });
    const [notice] = sent('alert-notifications');
    expect(notice).toMatchObject({ rule_id: rule.id, email_recipients: ['rule@example.com'] });
    expect(notice.own_recipients_only).toBeUndefined();
  });

  it('a rule with tuned channels is told besides its incident, one without is not', async () => {
    const s = await setup();
    const [tuned, plain] = [await wordRule(s, 'tuned', 'critical'), await wordRule(s, 'plain', 'critical')];
    const channel = await db
      .insertInto('notification_channels')
      .values({ organization_id: s.orgId, name: 'mine', type: 'email', enabled: true, config: JSON.stringify({ recipients: ['a@example.com'] }) as never })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db.insertInto('sigma_rule_overrides').values({ sigma_rule_id: tuned.id, organization_id: s.orgId, channel_ids: [channel.id] }).execute();
    await see(s, { word: 'tuned', metadata: { client_ip: IP } }, { word: 'plain', metadata: { client_ip: IP } });
    expect(sent('alert-notifications').map((n) => n.rule_id)).toEqual([tuned.id]);
    expect(plain.id).not.toBe(tuned.id);
  });
});
