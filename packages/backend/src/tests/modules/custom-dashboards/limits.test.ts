import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import yaml from 'js-yaml';
import { randomUUID } from 'crypto';
import { db } from '../../../database/index.js';
import { customDashboardsRoutes } from '../../../modules/custom-dashboards/routes.js';
import { createTestContext, createTestSession } from '../../helpers/index.js';

const BASE = '/api/v1/dashboards';

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let token: string;

beforeAll(async () => {
  app = Fastify({ bodyLimit: 4 * 1024 * 1024 });
  await app.register(customDashboardsRoutes, { prefix: BASE });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  ctx = await createTestContext();
  token = (await createTestSession(ctx.user.id)).token;
});

const ids = (n: number) => Array.from({ length: n }, () => randomUUID());

function panel(i: number, config: Record<string, unknown> = {}) {
  return {
    id: `panel-${i}`,
    layout: { x: 0, y: i * 3, w: 4, h: 3 },
    config: {
      type: 'alert_status',
      title: 'Alerts',
      source: 'alerts',
      projectId: null,
      ruleIds: [] as string[],
      showHistory: false,
      limit: 5,
      ...config,
    },
  };
}
const panels = (n: number) => Array.from({ length: n }, (_, i) => panel(i));

const send = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
  app.inject({ method, url: `${BASE}${url}`, headers: { Authorization: `Bearer ${token}` }, payload });

const create = (body: Record<string, unknown>) =>
  send('POST', '', { organizationId: ctx.organization.id, name: 'Board', ...body });

const importYaml = (text: string) =>
  send('POST', '/import-yaml', { organizationId: ctx.organization.id, yaml: text });

const importPanels = (list: unknown[], extra: Record<string, unknown> = {}) =>
  importYaml(yaml.dump({ name: 'Imported', schema_version: 2, panels: list, ...extra }, { noRefs: true }));

const q = () => `?organizationId=${ctx.organization.id}`;

const count = async () =>
  Number(
    (
      await db
        .selectFrom('custom_dashboards')
        .select((eb) => eb.fn.countAll().as('n'))
        .where('organization_id', '=', ctx.organization.id)
        .executeTakeFirstOrThrow()
    ).n,
  );

/** A dashboard stored before the limits existed. */
async function stored(list: unknown[]): Promise<string> {
  const row = await db
    .insertInto('custom_dashboards')
    .values({
      organization_id: ctx.organization.id,
      created_by: ctx.user.id,
      name: 'Old board',
      schema_version: 2,
      panels: JSON.stringify(list) as never,
      variables: '[]',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

describe('number of panels', () => {
  it('takes 100 on create and import, and names the limit at 101', async () => {
    expect((await create({ panels: panels(100) })).statusCode).toBe(201);
    expect((await importPanels(panels(100))).statusCode).toBe(201);

    for (const res of [await create({ panels: panels(101) }), await importPanels(panels(101))]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('at most 100 panels');
    }
    expect(await count()).toBe(2);
  });

  it('keeps an update within 100', async () => {
    const id = (await create({ panels: panels(100) })).json().dashboard.id;
    expect((await send('PUT', `/${id}${q()}`, { panels: panels(100) })).statusCode).toBe(200);
    const res = await send('PUT', `/${id}${q()}`, { panels: panels(101) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('at most 100 panels');
  });

  it('does not add a panel past the hundredth', async () => {
    const id = (await create({ panels: panels(99) })).json().dashboard.id;
    expect((await send('POST', `/${id}/panels${q()}`, { config: panel(0).config })).statusCode).toBe(201);
    const res = await send('POST', `/${id}/panels${q()}`, { config: panel(0).config });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('at most 100 panels');
  });
});

describe('a dashboard stored over the limits', () => {
  it('loads, saves as it is or smaller, copies, and does not grow', async () => {
    const list = [...panels(119), panel(119, { ruleIds: ids(250) })];
    const id = await stored(list);

    const loaded = await send('GET', `/${id}${q()}`);
    expect(loaded.json().dashboard.panels).toHaveLength(120);

    const put = (next: unknown[]) => send('PUT', `/${id}${q()}`, { panels: next });
    expect((await put(list)).statusCode).toBe(200);
    expect((await put([...list, panel(120)])).statusCode).toBe(400);
    const grown = list.map((p, i) => (i === 119 ? panel(119, { ruleIds: ids(251) }) : p));
    expect((await put(grown)).statusCode).toBe(400);
    expect((await send('PUT', `/${id}${q()}`, { variables: [] })).statusCode).toBe(200);
    expect((await send('POST', `/${id}/duplicate${q()}`, {})).statusCode).toBe(201);
    expect((await put(list.slice(1))).statusCode).toBe(200);
    expect((await put(panels(100))).statusCode).toBe(200);
  });

  it('reads a repeated choice once, so the panel can be saved', async () => {
    const config = {
      type: 'live_log_stream',
      title: 'Live',
      source: 'logs',
      projectId: null,
      service: null,
      levels: Array(12).fill('error'),
      maxRows: 50,
    };
    const id = await stored([{ id: 'p', layout: { x: 0, y: 0, w: 4, h: 3 }, config }]);
    const loaded = (await send('GET', `/${id}${q()}`)).json().dashboard.panels;
    expect(loaded[0].config.levels).toEqual(['error']);
    expect((await send('PUT', `/${id}${q()}`, { panels: loaded })).statusCode).toBe(200);
  });
});

describe('lists inside a panel', () => {
  it('takes 200 ids and names the limit at 201', async () => {
    const withIds = (n: number) => [panel(0, { ruleIds: ids(n) })];
    expect((await create({ panels: withIds(200) })).statusCode).toBe(201);
    expect((await importPanels(withIds(200))).statusCode).toBe(201);
    for (const res of [await create({ panels: withIds(201) }), await importPanels(withIds(201))]) {
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('at most 200 ids in "ruleIds"');
    }

    const monitors = panel(0).config as Record<string, unknown>;
    const res = await create({
      panels: [
        {
          ...panel(0),
          config: {
            type: 'monitor_status',
            title: monitors.title,
            source: 'monitors',
            projectId: null,
            monitorIds: ids(201),
            limit: 5,
          },
        },
      ],
    });
    expect(res.json().error).toContain('at most 200 ids in "monitorIds"');
  });

  it('takes no more choices than there are', async () => {
    const stream = (levels: string[]) => [
      {
        ...panel(0),
        config: { type: 'live_log_stream', title: 'Live', source: 'logs', projectId: null, service: null, levels, maxRows: 50 },
      },
    ];
    const all = ['debug', 'info', 'warn', 'error', 'critical'];
    expect((await create({ panels: stream(all) })).statusCode).toBe(201);
    const res = await create({ panels: stream([...all, 'info']) });
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.json().details)).toContain('<=5 items');
  });
});

describe('imported YAML', () => {
  it('takes back its own export of a full dashboard', async () => {
    const full = Array.from({ length: 100 }, (_, i) => panel(i, { ruleIds: ids(200) }));
    const made = await create({ panels: full });
    expect(made.statusCode).toBe(201);
    const exported = await send('GET', `/${made.json().dashboard.id}/export-yaml${q()}`);
    expect(Buffer.byteLength(exported.body)).toBeLessThan(1024 * 1024);
    expect((await importYaml(exported.body)).statusCode).toBe(201);
  });

  it('is at most 1 MB of text', async () => {
    const res = await importYaml(`name: a\n# ${'x'.repeat(1024 * 1024)}`);
    expect(res.statusCode).toBe(400);
    expect(await count()).toBe(0);
  });

  it('keeps name and description to their length', async () => {
    expect((await importYaml(`name: ${'n'.repeat(200)}\nschema_version: 2\npanels: []\n`)).statusCode).toBe(201);
    expect((await importYaml(`name: ${'n'.repeat(201)}\n`)).json().error).toContain('at most 200');
    expect((await importYaml(`name: n\ndescription: ${'d'.repeat(2001)}\n`)).json().error).toContain('at most 2000');
  });

  it('refuses a short text that stands for a huge document, quickly and in little memory', async () => {
    const config = `{type: alert_status, title: A, source: alerts, projectId: null, showHistory: false, limit: 5, ruleIds: &ids [${ids(1000).join(', ')}]}`;
    const first = `  - &p {id: a, layout: {x: 0, y: 0, w: 4, h: 3}, config: ${config}}\n`;
    const text = `name: a\nschema_version: 2\npanels:\n${first}${'  - *p\n'.repeat(20000)}`;
    expect(Buffer.byteLength(text)).toBeLessThan(200 * 1024);

    const before = process.memoryUsage().heapUsed;
    const start = performance.now();
    const res = await importYaml(text);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(200 * 1024 * 1024);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('more than 2 MB');
    expect(await count()).toBe(0);
  });
});
