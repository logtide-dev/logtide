import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { computeProjectReadiness, readinessForProject, runDueReadiness } from '../../../modules/sigma/logsource/readiness.js';
import { requestReadiness } from '../../../modules/sigma/logsource/readiness-queue.js';
import { createMappings } from '../../../modules/sigma/logsource/mapping-service.js';
import { askForFreshFacts, retryAfter, SAMPLE_LOGS, SAMPLE_MINUTES, type FactLogs } from '../../../modules/sigma/logsource/service-facts.js';
import { listSuggestions } from '../../../modules/sigma/logsource/suggestion-service.js';
import { createTestContext, createTestSigmaRule } from '../../helpers/factories.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Service { keys: string[]; products?: string[]; fail?: boolean; slowMs?: number; ago?: number }

/** Logs that count how often, and how widely, they are read. */
function fakeLogs(services: Record<string, Service>) {
  const reads: { service: string; from: Date; to: Date; minutes?: Date[]; sampleSize?: number }[] = [];
  const state = { complete: true, listFails: false };
  const logs = {
    getServiceActivity: vi.fn(async ({ to }) => {
      if (state.listFails) throw new Error('the list timed out');
      const newest = Math.floor(to.getTime() / MINUTE) * MINUTE;
      return {
        complete: state.complete,
        services: Object.entries(services).map(([service, { ago = 0 }]) => ({
          service, minutes: [1, 300, 5000].map((m) => new Date(newest - ago - m * MINUTE)),
        })),
      };
    }),
    discoverMetadataKeys: vi.fn(async (params) => {
      const { keys, fail, slowMs } = services[params.service as string];
      reads.push(params as never);
      if (slowMs) await wait(slowMs);
      if (fail) throw new Error('Query timed out');
      return keys.map((key) => ({ key, occurrences: 1 }));
    }),
    distinct: vi.fn(async (params) => {
      reads.push(params as never);
      return { values: services[params.service as string].products ?? [] };
    }),
  };
  return { logs: logs as unknown as FactLogs & typeof logs, reads, state, services };
}

describe('what is known of each service', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  async function setup() {
    const ctx = await createTestContext();
    const orgId = ctx.organization.id;
    const rule = async (title: string, logsource: object, field: string) =>
      (await createTestSigmaRule({ organizationId: orgId, title, logsource, detection: { selection: { [field]: 'x' }, condition: 'selection' } })).id;
    const s = {
      orgId, projectId: ctx.project.id, userId: ctx.user.id,
      nginx: await rule('nginx', { service: 'nginx' }, 'agent'),
      billing: await rule('billing', { service: 'billing' }, 'amount'),
      nobody: await rule('nobody', { service: 'sshd' }, 'user'),
    };
    const run = (fake: ReturnType<typeof fakeLogs>, budgetMs?: number) =>
      computeProjectReadiness(orgId, s.projectId, new Date(), { logs: fake.logs, ...(budgetMs !== undefined && { budgetMs }) });
    const states = async () => {
      const byId = new Map((await readinessForProject(orgId, s.projectId)).map((r) => [r.ruleId, r.state]));
      return { nginx: byId.get(s.nginx), billing: byId.get(s.billing), nobody: byId.get(s.nobody) };
    };
    const project = () =>
      db.selectFrom('sigma_readiness_state').selectAll().where('project_id', '=', s.projectId).executeTakeFirst();
    const facts = () =>
      db.selectFrom('sigma_service_facts').selectAll().where('project_id', '=', s.projectId).orderBy('service').execute();
    const age = (service: string, by: number, column: 'checked_at' | 'retry_at' = 'checked_at') =>
      db.updateTable('sigma_service_facts').set({ [column]: new Date(Date.now() - by) }).where('project_id', '=', s.projectId).where('service', '=', service).execute();
    return { ...s, run, states, project, facts, age };
  }

  it('one service that fails leaves the others alone, is not known yet, and comes back on its own', async () => {
    const s = await setup();
    const fake = fakeLogs({ nginx: { keys: ['agent'], fail: true }, billing: { keys: ['amount'] } });
    await s.run(fake);
    expect(await s.states()).toEqual({ nginx: 'unknown', billing: 'can_match', nobody: 'no_logs' });
    const state = await s.project();
    expect(state).toMatchObject({ claimed_at: null, failures: 0 });
    const inMinutes = (new Date(state!.resume_at!).getTime() - Date.now()) / MINUTE;
    expect(inMinutes).toBeGreaterThan(28);
    expect(inMinutes).toBeLessThanOrEqual(30);

    // Before its time nothing is read, whatever else makes the project due.
    fake.reads.length = 0;
    await s.run(fake);
    expect(fake.reads).toEqual([]);

    fake.services.nginx.fail = false;
    await s.age('nginx', 1, 'retry_at');
    await s.run(fake);
    expect(fake.reads.map((r) => r.service)).toEqual(['nginx']);
    expect(await s.states()).toEqual({ nginx: 'can_match', billing: 'can_match', nobody: 'no_logs' });
    expect((await s.project())!.resume_at).toBeNull();
  });

  it('a service that fails after it was read once keeps what was known', async () => {
    const s = await setup();
    const fake = fakeLogs({ nginx: { keys: ['agent'] } });
    await s.run(fake);
    await s.age('nginx', 2 * DAY);
    await db.updateTable('sigma_service_facts').set({ last_minute: new Date(Date.now() - 2 * DAY) }).where('project_id', '=', s.projectId).execute();
    fake.services.nginx.fail = true;
    await s.run(fake);
    expect((await s.states()).nginx).toBe('can_match');
    expect(await s.facts()).toMatchObject([{ service: 'nginx', failures: 1, retry_at: expect.any(Date) }]);
  });

  it('stops when its time is up and goes on from there: no service is read twice', async () => {
    const s = await setup();
    const names = Array.from({ length: 12 }, (_, i) => `svc-${i}`);
    const fake = fakeLogs(Object.fromEntries([...names, 'billing'].map((name) => [name, { keys: ['amount'], slowMs: 100 }])));
    await s.run(fake, 400);
    const first = fake.reads.length;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(13);
    expect((await s.facts()).filter((f) => f.checked_at)).toHaveLength(first);
    // The project comes back in a minute, not in half an hour and not from zero.
    expect(new Date((await s.project())!.resume_at!).getTime()).toBeLessThan(Date.now() + 2 * MINUTE);

    for (let i = 0; i < 12 && (await s.project())!.resume_at; i++) await s.run(fake, 400);
    expect(fake.reads.map((r) => r.service).sort()).toEqual([...names, 'billing'].sort());
    expect((await s.states()).billing).toBe('can_match');
  });

  it('reads only the minutes a service wrote in, with a small sample', async () => {
    const s = await setup();
    const fake = fakeLogs({ nginx: { keys: ['agent', 'product'], products: ['linux'], ago: 3 * DAY } });
    await s.run(fake);
    expect(fake.logs.getServiceActivity.mock.calls[0][0]).toMatchObject({ projectId: s.projectId, minutes: SAMPLE_MINUTES });
    const [sample, ...values] = fake.reads;
    expect(sample.sampleSize).toBe(SAMPLE_LOGS);
    expect(sample.minutes).toHaveLength(3);
    expect(values).toHaveLength(3);
    for (const read of values) expect(read.to.getTime() - read.from.getTime()).toBeLessThan(MINUTE);
    expect((await s.facts())[0].products).toEqual(['linux']);
  });

  it('a mapping that changes reads no log again, unless somebody asks for it', async () => {
    const s = await setup();
    const fake = fakeLogs({ edge: { keys: ['user_agent'] } });
    const web = (await createTestSigmaRule({
      organizationId: s.orgId, title: 'web', logsource: { category: 'webserver' },
      detection: { selection: { 'cs-user-agent': 'x' }, condition: 'selection' },
    })).id;
    const state = async () => (await readinessForProject(s.orgId, s.projectId)).find((r) => r.ruleId === web)!.state;
    await s.run(fake);
    expect(await state()).toBe('no_logs');
    fake.reads.length = 0;
    await createMappings({ organizationId: s.orgId, servicePattern: 'edge', targets: [{ category: 'webserver' }], userId: s.userId });
    await s.run(fake);
    expect(await state()).toBe('can_match');
    expect(fake.reads).toEqual([]);

    await askForFreshFacts(s.orgId);
    await s.run(fake);
    expect(fake.reads).toHaveLength(1);
    expect((await s.facts())[0].retry_at).toBeNull();
  });

  it('keeps a field the small sample missed for a week, and forgets a service silent for as long', async () => {
    const s = await setup();
    const fake = fakeLogs({ nginx: { keys: ['agent', 'rare'] }, old: { keys: ['a'] } });
    await s.run(fake);
    const day = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
    await db
      .updateTable('sigma_service_facts')
      .set({ keys: JSON.stringify({ rare: day(3), ancient: day(9) }), checked_at: new Date(Date.now() - 2 * DAY), last_minute: new Date(Date.now() - 2 * DAY) })
      .where('project_id', '=', s.projectId).where('service', '=', 'nginx').execute();
    fake.services.nginx.keys = ['agent'];
    delete fake.services.old;
    await s.run(fake);
    const rows = await s.facts();
    expect(rows.map((r) => r.service)).toEqual(['nginx']);
    expect(Object.keys(rows[0].keys).sort()).toEqual(['agent', 'rare']);
  });

  it('does not say "no logs" while services may be missing from the list', async () => {
    const s = await setup();
    const fake = fakeLogs({ nginx: { keys: ['agent'] }, billing: { keys: ['amount'] } });
    await s.run(fake);
    fake.state.complete = false;
    delete fake.services.billing;
    await s.run(fake);
    // What was known of a service that is not listed stays.
    expect(await s.states()).toEqual({ nginx: 'can_match', billing: 'can_match', nobody: 'unknown' });
    expect((await s.project())!.resume_at).not.toBeNull();
  });

  it('a project whose services cannot be listed keeps its states and waits longer each time', async () => {
    const s = await setup();
    const fake = fakeLogs({ nginx: { keys: ['agent'] }, billing: { keys: ['amount'] } });
    await s.run(fake);
    const before = await s.states();
    const list = vi.spyOn(reservoir, 'getServiceActivity').mockImplementation(async ({ projectId }) => {
      if (projectId === s.projectId) throw new Error('Query timed out');
      return { services: [], complete: true };
    });
    const asked = () => list.mock.calls.filter(([p]) => p.projectId === s.projectId).length;
    const due = () => runDueReadiness({ pauseMs: 0, maxProjects: 1000 });

    await requestReadiness(s.orgId);
    await due();
    expect(asked()).toBe(1);
    expect(await s.states()).toEqual(before);
    expect(await s.project()).toMatchObject({ claimed_at: null, failures: 1 });
    await due();
    expect(asked()).toBe(1);

    await db.updateTable('sigma_readiness_state').set({ resume_at: new Date(Date.now() - 1) }).where('project_id', '=', s.projectId).execute();
    await due();
    expect(asked()).toBe(2);
    const state = (await s.project())!;
    expect(state.failures).toBe(2);
    expect(new Date(state.resume_at!).getTime()).toBeGreaterThan(Date.now() + 55 * MINUTE);
    // Asked for by hand it is tried at once.
    await requestReadiness(s.orgId);
    await due();
    expect(asked()).toBe(3);
  });

  it('waits half an hour, then twice as long each time, a day at most', () => {
    expect([1, 2, 3, 20].map(retryAfter)).toEqual([HOUR / 2, HOUR, 2 * HOUR, DAY]);
  });

  it('is kept per project and organization', async () => {
    const [a, b] = [await setup(), await setup()];
    await a.run(fakeLogs({ nginx: { keys: ['agent'] } }));
    await b.run(fakeLogs({ nginx: { keys: ['other'] } }));
    expect((await a.states()).nginx).toBe('can_match');
    expect((await b.states()).nginx).toBe('missing_fields');
    await askForFreshFacts(a.orgId);
    expect((await b.facts())[0].retry_at).toBeNull();
  });

  describe('suggestions', () => {
    const auditd = { keys: ['type', 'exe', 'syscall', 'auid', 'a0', 'comm', 'pid'] };

    it('use what is known without reading a log', async () => {
      const s = await setup();
      const fake = fakeLogs({ 'host-7': auditd, 'nginx-edge': { keys: [] } });
      await s.run(fake);
      fake.reads.length = 0;
      const { suggestions, complete } = await listSuggestions(s.orgId, undefined, { logs: fake.logs });
      expect(complete).toBe(true);
      expect(suggestions.map((x) => [x.service, x.reason])).toContainEqual(['nginx-edge', 'service_name']);
      expect(fake.reads).toEqual([]);
    });

    it('a service that fails, or is slow, costs only its own suggestion', async () => {
      const s = await setup();
      const fake = fakeLogs({ broken: { keys: [], fail: true }, 'nginx-edge': { keys: [] } });
      const failed = await listSuggestions(s.orgId, undefined, { logs: fake.logs });
      expect(failed).toMatchObject({ complete: false, suggestions: [{ service: 'nginx-edge' }] });

      fake.services.broken = { keys: [], slowMs: 3_000 };
      const started = Date.now();
      const slow = await listSuggestions(s.orgId, undefined, { logs: fake.logs, budgetMs: 200 });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(slow).toMatchObject({ complete: false, suggestions: [{ service: 'nginx-edge' }] });

      fake.state.listFails = true;
      await s.run(fakeLogs({ 'nginx-old': { keys: [] } }));
      expect(await listSuggestions(s.orgId, undefined, { logs: fake.logs })).toMatchObject({ complete: false, suggestions: [{ service: 'nginx-old' }] });
    });
  });
});
