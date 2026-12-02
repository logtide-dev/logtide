import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import { customDashboardsRoutes } from '../../../modules/custom-dashboards/routes.js';
import { fetchPanelData } from '../../../modules/custom-dashboards/panel-data-service.js';
import { createTestContext, createTestSession } from '../../helpers/index.js';

// Mock panel data service so we don't need real DB queries for data endpoint
// Partial mock: fetchPanelData is stubbed (its behavior has its own suites),
// while applyTimeRangeOverride stays real so the batch route's override
// wiring is exercised end to end.
vi.mock('../../../modules/custom-dashboards/panel-data-service.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../../modules/custom-dashboards/panel-data-service.js')
  >();
  return {
    ...actual,
    fetchPanelData: vi.fn().mockResolvedValue({ rows: [] }),
  };
});

function authHeaders(token: string) {
  return { Authorization: `Bearer ${token}` };
}

function makePanel(id = 'panel-1') {
  return {
    id,
    layout: { x: 0, y: 0, w: 4, h: 3 },
    config: {
      type: 'time_series',
      title: 'Logs',
      source: 'logs',
      projectId: null,
      interval: '24h',
      levels: ['info'],
      service: null,
    },
  };
}

let app: FastifyInstance;
let ctx: Awaited<ReturnType<typeof createTestContext>>;
let authToken: string;

beforeAll(async () => {
  app = Fastify();
  await app.register(customDashboardsRoutes, { prefix: '/api/v1/dashboards' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  ctx = await createTestContext();
  const session = await createTestSession(ctx.user.id);
  authToken = session.token;
});

describe('POST /api/v1/dashboards', () => {
  it('creates a dashboard', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'New Dashboard' },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.payload);
    expect(body.dashboard.name).toBe('New Dashboard');
  });

  it('creates with panels', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: {
        organizationId: ctx.organization.id,
        name: 'With panels',
        panels: [makePanel()],
      },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).dashboard.panels).toHaveLength(1);
  });

  it('returns 400 for invalid panel config', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: {
        organizationId: ctx.organization.id,
        name: 'Bad panels',
        panels: [{ id: 'x', layout: { x: 0, y: 0, w: 1, h: 1 }, config: { type: 'nonexistent_type' } }],
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 401 without auth', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      payload: { organizationId: ctx.organization.id, name: 'Unauth' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('returns 400 without organizationId', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { name: 'No org' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('Access control - 403 for non-members', () => {
  let strangerToken: string;

  beforeEach(async () => {
    const { createTestUser } = await import('../../helpers/factories.js');
    const stranger = await createTestUser();
    const session = await createTestSession(stranger.id);
    strangerToken = session.token;
  });

  it('POST / returns 403 for non-member', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(strangerToken),
      payload: { organizationId: ctx.organization.id, name: 'Hack' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('GET / returns 403 for non-member', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards?organizationId=${ctx.organization.id}`,
      headers: authHeaders(strangerToken),
    });
    expect(res.statusCode).toBe(403);
  });

  it('GET /default returns 403 for non-member', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards/default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(strangerToken),
    });
    expect(res.statusCode).toBe(403);
  });

  it('PUT /:id returns 403 for non-member', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'D' },
    });
    const { dashboard } = JSON.parse(createRes.payload);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`,
      headers: authHeaders(strangerToken),
      payload: { name: 'X' },
    });
    expect(res.statusCode).toBe(403);
  });

  it('DELETE /:id returns 403 for non-member', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'D' },
    });
    const { dashboard } = JSON.parse(createRes.payload);
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`,
      headers: authHeaders(strangerToken),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('GET /api/v1/dashboards', () => {
  it('lists dashboards', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'D1' },
    });

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).dashboards.length).toBeGreaterThan(0);
  });

  it('returns 400 without organizationId', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 401 without auth', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards?organizationId=${ctx.organization.id}`,
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/v1/dashboards/default', () => {
  it('creates and returns default dashboard', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards/default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(body.dashboard.isDefault).toBe(true);
    expect(body.dashboard.panels.length).toBeGreaterThan(0);
  });

  it('returns 400 without organizationId', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboards/default',
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /api/v1/dashboards/:id', () => {
  it('returns a dashboard by id', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'Single' },
    });
    const { dashboard } = JSON.parse(createRes.payload);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).dashboard.id).toBe(dashboard.id);
  });

  it('returns 404 for unknown id', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards/00000000-0000-0000-0000-000000000000?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('PUT /api/v1/dashboards/:id', () => {
  it('updates a dashboard', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'Old' },
    });
    const { dashboard } = JSON.parse(createRes.payload);

    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
      payload: { name: 'Updated' },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).dashboard.name).toBe('Updated');
  });
});

describe('DELETE /api/v1/dashboards/:id', () => {
  it('deletes a non-default dashboard', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'To delete' },
    });
    const { dashboard } = JSON.parse(createRes.payload);

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(204);
  });

  it('returns 400 when trying to delete default dashboard', async () => {
    const defaultRes = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards/default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    const { dashboard } = JSON.parse(defaultRes.payload);

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /api/v1/dashboards/import-yaml', () => {
  it('imports a dashboard from YAML', async () => {
    const yaml = `
name: YAML Import
schema_version: 1
panels:
  - id: p1
    layout: { x: 0, y: 0, w: 4, h: 3 }
    config:
      type: time_series
      title: Logs
      source: logs
      projectId: null
      interval: "24h"
      levels: [info]
      service: null
`;
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards/import-yaml',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, yaml },
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).dashboard.name).toBe('YAML Import');
  });

  it('returns 400 for invalid YAML', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards/import-yaml',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, yaml: ': invalid: {{' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /api/v1/dashboards/:id/export-yaml', () => {
  it('exports a dashboard as YAML', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'Export me' },
    });
    const { dashboard } = JSON.parse(createRes.payload);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards/${dashboard.id}/export-yaml?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-yaml');
    expect(res.payload).toContain('name: Export me');
  });

  it('returns 404 for unknown dashboard', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/dashboards/00000000-0000-0000-0000-000000000000/export-yaml?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /api/v1/dashboards/:id/panels/data', () => {
  it('returns panel data for a dashboard', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: {
        organizationId: ctx.organization.id,
        name: 'Data dash',
        panels: [makePanel('p-data')],
      },
    });
    const { dashboard } = JSON.parse(createRes.payload);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${dashboard.id}/panels/data`,
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.payload).panels).toBeDefined();
  });

  it('returns 404 for unknown dashboard', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/00000000-0000-0000-0000-000000000000/panels/data`,
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id },
    });
    expect(res.statusCode).toBe(404);
  });

  it('filters panels by panelIds when specified', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: {
        organizationId: ctx.organization.id,
        name: 'Filter dash',
        panels: [makePanel('panel-a'), makePanel('panel-b')],
      },
    });
    const { dashboard } = JSON.parse(createRes.payload);

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${dashboard.id}/panels/data`,
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, panelIds: ['panel-a'] },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.payload);
    expect(Object.keys(body.panels)).toContain('panel-a');
  });

  it('returns 400 when organizationId missing from panels/data', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/00000000-0000-0000-0000-000000000000/panels/data`,
      headers: authHeaders(authToken),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('applies the dashboard-level timeRange override (#305)', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: {
        organizationId: ctx.organization.id,
        name: 'Override dash',
        panels: [makePanel('p-override')],
      },
    });
    const { dashboard } = JSON.parse(createRes.payload);

    // The stored panel is a 24h time_series; with the override the fetcher
    // must receive a config rewritten to 15m for this request only.
    vi.mocked(fetchPanelData).mockClear();
    const overridden = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${dashboard.id}/panels/data`,
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, timeRange: '15m' },
    });
    expect(overridden.statusCode).toBe(200);
    expect(fetchPanelData).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'time_series', interval: '15m' }),
      expect.anything(),
    );

    // Without the override the stored config wins again (nothing persisted).
    vi.mocked(fetchPanelData).mockClear();
    const plain = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${dashboard.id}/panels/data`,
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id },
    });
    expect(plain.statusCode).toBe(200);
    expect(fetchPanelData).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'time_series', interval: '24h' }),
      expect.anything(),
    );
  });

  it('rejects an unknown timeRange override', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/00000000-0000-0000-0000-000000000000/panels/data`,
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, timeRange: '2h' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /api/v1/dashboards/:id/set-default', () => {
  async function makeDashboard(payload: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name: 'D', ...payload },
    });
    return JSON.parse(res.body).dashboard;
  }

  it('promotes a dashboard to default', async () => {
    const d = await makeDashboard();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${d.id}/set-default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).dashboard.isDefault).toBe(true);
  });

  it('returns 400 without organizationId', async () => {
    const d = await makeDashboard();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${d.id}/set-default`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 403 for non-member', async () => {
    const d = await makeDashboard();
    const otherCtx = await createTestContext();
    const otherSession = await createTestSession(otherCtx.user.id);
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${d.id}/set-default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(otherSession.token),
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 404 for unknown dashboard', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/00000000-0000-0000-0000-000000000000/set-default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 400 when promoting a personal dashboard', async () => {
    const d = await makeDashboard({ isPersonal: true });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${d.id}/set-default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 when promoting a project-scoped dashboard', async () => {
    const d = await makeDashboard({ projectId: ctx.project.id });
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${d.id}/set-default?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /api/v1/dashboards/:id/duplicate', () => {
  async function makeSource(name = 'Source') {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/dashboards',
      headers: authHeaders(authToken),
      payload: { organizationId: ctx.organization.id, name, panels: [makePanel()] },
    });
    return JSON.parse(res.payload).dashboard as { id: string; name: string };
  }

  it('duplicates and returns 201 with the copy', async () => {
    const src = await makeSource();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
      payload: {},
    });
    expect(res.statusCode).toBe(201);
    const { dashboard } = JSON.parse(res.payload);
    expect(dashboard.id).not.toBe(src.id);
    expect(dashboard.name).toBe('Source (copy)');
    expect(dashboard.panels).toHaveLength(1);
  });

  it('accepts a name override and an empty body', async () => {
    const src = await makeSource();
    const named = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
      payload: { name: 'Renamed copy' },
    });
    expect(JSON.parse(named.payload).dashboard.name).toBe('Renamed copy');

    const noBody = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
    });
    expect(noBody.statusCode).toBe(201);
  });

  it('duplicate returns 404 for unknown id', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/00000000-0000-0000-0000-000000000000/duplicate?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it('returns 404 for the personal dashboard of another member', async () => {
    const src = await makeSource('Mine');
    await app.inject({
      method: 'PUT',
      url: `/api/v1/dashboards/${src.id}?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
      payload: { isPersonal: true },
    });
    const { createTestUser } = await import('../../helpers/factories.js');
    const { db } = await import('../../../database/index.js');
    const member = await createTestUser();
    await db
      .insertInto('organization_members')
      .values({ organization_id: ctx.organization.id, user_id: member.id, role: 'member' })
      .execute();
    const memberToken = (await createTestSession(member.id)).token;

    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`,
      headers: authHeaders(memberToken),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it('duplicate returns 403 for non-member', async () => {
    const src = await makeSource();
    const { createTestUser } = await import('../../helpers/factories.js');
    const stranger = await createTestUser();
    const strangerToken = (await createTestSession(stranger.id)).token;
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`,
      headers: authHeaders(strangerToken),
      payload: {},
    });
    expect(res.statusCode).toBe(403);
  });

  it('returns 400 without organizationId', async () => {
    const src = await makeSource();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${src.id}/duplicate`,
      headers: authHeaders(authToken),
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('records a dashboard.created audit entry with duplicatedFrom', async () => {
    const { db } = await import('../../../database/index.js');
    const src = await makeSource();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`,
      headers: authHeaders(authToken),
      payload: {},
    });
    const copyId = JSON.parse(res.payload).dashboard.id as string;
    const row = await db
      .selectFrom('audit_log')
      .selectAll()
      .where('resource_id', '=', copyId)
      .executeTakeFirstOrThrow();
    expect(row.action).toBe('dashboard.created');
    expect(row.organization_id).toBe(ctx.organization.id);
    expect((row.metadata as { duplicatedFrom: string }).duplicatedFrom).toBe(src.id);
  });
});

describe('GET /api/v1/dashboards/templates', () => {
  it('lists the starter templates', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboards/templates',
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(200);
    const { templates } = JSON.parse(res.payload);
    expect(templates.map((t: { id: string }) => t.id)).toEqual([
      'service-health',
      'errors-overview',
      'web-vitals',
      'security-overview',
    ]);
    expect(templates[0]).toEqual(
      expect.objectContaining({
        name: expect.any(String),
        description: expect.any(String),
        panelCount: expect.any(Number),
        panelTypes: expect.any(Array),
      })
    );
  });

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/dashboards/templates' });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /api/v1/dashboards/from-template', () => {
  const post = (token: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/dashboards/from-template',
      headers: authHeaders(token),
      payload,
    });

  it('creates a dashboard from a template (201) and audits it', async () => {
    const { db } = await import('../../../database/index.js');
    const res = await post(authToken, {
      organizationId: ctx.organization.id,
      templateId: 'web-vitals',
      projectId: ctx.project.id,
    });
    expect(res.statusCode).toBe(201);
    const { dashboard } = JSON.parse(res.payload);
    expect(dashboard.name).toBe('Web vitals');
    expect(dashboard.panels.length).toBeGreaterThan(0);

    const row = await db
      .selectFrom('audit_log')
      .selectAll()
      .where('resource_id', '=', dashboard.id)
      .executeTakeFirstOrThrow();
    expect(row.action).toBe('dashboard.imported');
    expect((row.metadata as { templateId: string }).templateId).toBe('web-vitals');
  });

  it('accepts a name override and a null project', async () => {
    const res = await post(authToken, {
      organizationId: ctx.organization.id,
      templateId: 'service-health',
      projectId: null,
      name: 'Prod health',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).dashboard.name).toBe('Prod health');
  });

  it('returns 404 for an unknown template', async () => {
    const res = await post(authToken, { organizationId: ctx.organization.id, templateId: 'nope' });
    expect(res.statusCode).toBe(404);
  });

  it('returns 400 for a project of another organization', async () => {
    const other = await createTestContext();
    const res = await post(authToken, {
      organizationId: ctx.organization.id,
      templateId: 'service-health',
      projectId: other.project.id,
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for an invalid body', async () => {
    const res = await post(authToken, { organizationId: 'not-a-uuid', templateId: 'service-health' });
    expect(res.statusCode).toBe(400);
  });

  it('returns 403 for a non-member', async () => {
    const { createTestUser } = await import('../../helpers/factories.js');
    const stranger = await createTestUser();
    const strangerToken = (await createTestSession(stranger.id)).token;
    const res = await post(strangerToken, {
      organizationId: ctx.organization.id,
      templateId: 'service-health',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('GET /api/v1/dashboards/templates', () => {
  it('lists the starter templates', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/dashboards/templates',
      headers: authHeaders(authToken),
    });
    expect(res.statusCode).toBe(200);
    const { templates } = JSON.parse(res.payload);
    expect(templates.map((t: { id: string }) => t.id)).toEqual([
      'service-health',
      'errors-overview',
      'web-vitals',
      'security-overview',
    ]);
    expect(templates[0]).toEqual(
      expect.objectContaining({
        name: expect.any(String),
        description: expect.any(String),
        panelCount: expect.any(Number),
        panelTypes: expect.any(Array),
      })
    );
  });

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/dashboards/templates' });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /api/v1/dashboards/from-template', () => {
  const post = (token: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/dashboards/from-template',
      headers: authHeaders(token),
      payload,
    });

  it('creates a dashboard from a template (201) and audits it', async () => {
    const { db } = await import('../../../database/index.js');
    const res = await post(authToken, {
      organizationId: ctx.organization.id,
      templateId: 'web-vitals',
      projectId: ctx.project.id,
    });
    expect(res.statusCode).toBe(201);
    const { dashboard } = JSON.parse(res.payload);
    expect(dashboard.name).toBe('Web vitals');
    expect(dashboard.panels.length).toBeGreaterThan(0);

    const row = await db
      .selectFrom('audit_log')
      .selectAll()
      .where('resource_id', '=', dashboard.id)
      .executeTakeFirstOrThrow();
    expect(row.action).toBe('dashboard.imported');
    expect((row.metadata as { templateId: string }).templateId).toBe('web-vitals');
  });

  it('accepts a name override and a null project', async () => {
    const res = await post(authToken, {
      organizationId: ctx.organization.id,
      templateId: 'service-health',
      projectId: null,
      name: 'Prod health',
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).dashboard.name).toBe('Prod health');
  });

  it('returns 404 for an unknown template', async () => {
    const res = await post(authToken, { organizationId: ctx.organization.id, templateId: 'nope' });
    expect(res.statusCode).toBe(404);
  });

  it('returns 400 for a project of another organization', async () => {
    const other = await createTestContext();
    const res = await post(authToken, {
      organizationId: ctx.organization.id,
      templateId: 'service-health',
      projectId: other.project.id,
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for an invalid body', async () => {
    const res = await post(authToken, { organizationId: 'not-a-uuid', templateId: 'service-health' });
    expect(res.statusCode).toBe(400);
  });

  it('returns 403 for a non-member', async () => {
    const { createTestUser } = await import('../../helpers/factories.js');
    const stranger = await createTestUser();
    const strangerToken = (await createTestSession(stranger.id)).token;
    const res = await post(strangerToken, {
      organizationId: ctx.organization.id,
      templateId: 'service-health',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('dashboard project must belong to the organization', () => {
  async function dashboardCount(orgId: string) {
    const { db } = await import('../../../database/index.js');
    const row = await db
      .selectFrom('custom_dashboards')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', orgId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  const send = (method: 'POST' | 'PUT', url: string, payload: Record<string, unknown>) =>
    app.inject({ method, url, headers: authHeaders(authToken), payload });

  it('create refuses a project of another organization and writes nothing', async () => {
    const other = await createTestContext();
    const res = await send('POST', '/api/v1/dashboards', {
      organizationId: ctx.organization.id,
      name: 'Sneaky',
      projectId: other.project.id,
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.payload).error).toContain('Project does not belong');
    expect(await dashboardCount(ctx.organization.id)).toBe(0);
  });

  it('create refuses a soft-deleted project', async () => {
    const { db } = await import('../../../database/index.js');
    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', ctx.project.id).execute();
    const res = await send('POST', '/api/v1/dashboards', {
      organizationId: ctx.organization.id,
      name: 'Gone',
      projectId: ctx.project.id,
    });
    expect(res.statusCode).toBe(400);
    expect(await dashboardCount(ctx.organization.id)).toBe(0);
  });

  it('create still works for a project of the same organization', async () => {
    const res = await send('POST', '/api/v1/dashboards', {
      organizationId: ctx.organization.id,
      name: 'Mine',
      projectId: ctx.project.id,
    });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).dashboard.projectId).toBe(ctx.project.id);
  });

  it('update cannot move a dashboard to a project of another organization', async () => {
    const other = await createTestContext();
    const created = await send('POST', '/api/v1/dashboards', { organizationId: ctx.organization.id, name: 'Stay' });
    const { dashboard } = JSON.parse(created.payload);
    await send('PUT', `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`, {
      name: 'Stay 2',
      projectId: other.project.id,
    });
    const { db } = await import('../../../database/index.js');
    const row = await db.selectFrom('custom_dashboards').select('project_id').where('id', '=', dashboard.id).executeTakeFirstOrThrow();
    expect(row.project_id).toBeNull();
  });

  it('duplicate refuses a source whose project is not in the organization, writing nothing', async () => {
    const { db } = await import('../../../database/index.js');
    const other = await createTestContext();
    const src = await db
      .insertInto('custom_dashboards')
      .values({
        organization_id: ctx.organization.id,
        project_id: other.project.id,
        created_by: ctx.user.id,
        name: 'Legacy',
        schema_version: 1,
        panels: '[]' as never,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const res = await send('POST', `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`, {});
    expect(res.statusCode).toBe(400);
    expect(await dashboardCount(ctx.organization.id)).toBe(1);
  });

  it('import-yaml never attaches a project from the document', async () => {
    const other = await createTestContext();
    const yaml = `name: Imported
project_id: ${other.project.id}
projectId: ${other.project.id}
schema_version: 1
panels: []
`;
    const res = await send('POST', '/api/v1/dashboards/import-yaml', { organizationId: ctx.organization.id, yaml });
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.payload).dashboard.projectId).toBeNull();
  });

  it('from-template refuses a project of another organization and writes nothing', async () => {
    const other = await createTestContext();
    const res = await send('POST', '/api/v1/dashboards/from-template', {
      organizationId: ctx.organization.id,
      templateId: 'service-health',
      projectId: other.project.id,
    });
    expect(res.statusCode).toBe(400);
    expect(await dashboardCount(ctx.organization.id)).toBe(0);
  });
});

describe('panel project references must belong to the organization', () => {
  async function dashboardCount(orgId: string) {
    const { db } = await import('../../../database/index.js');
    const row = await db
      .selectFrom('custom_dashboards')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', orgId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  const send = (method: 'POST' | 'PUT', url: string, payload: Record<string, unknown>) =>
    app.inject({ method, url, headers: authHeaders(authToken), payload });

  const panelFor = (projectId: string) => ({ ...makePanel('p-foreign'), config: { ...makePanel().config, projectId } });

  it('create refuses a non-metrics panel pointing at a foreign project, writing nothing', async () => {
    const other = await createTestContext();
    const res = await send('POST', '/api/v1/dashboards', {
      organizationId: ctx.organization.id,
      name: 'Leaky',
      panels: [panelFor(other.project.id)],
    });
    expect(res.statusCode).toBe(400);
    expect(await dashboardCount(ctx.organization.id)).toBe(0);
  });

  it('create refuses a panel pointing at a soft-deleted project of the organization', async () => {
    const { db } = await import('../../../database/index.js');
    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', ctx.project.id).execute();
    const res = await send('POST', '/api/v1/dashboards', {
      organizationId: ctx.organization.id,
      name: 'Gone',
      panels: [panelFor(ctx.project.id)],
    });
    expect(res.statusCode).toBe(400);
    expect(await dashboardCount(ctx.organization.id)).toBe(0);
  });

  it('create accepts a panel pointing at a project of the organization', async () => {
    const res = await send('POST', '/api/v1/dashboards', {
      organizationId: ctx.organization.id,
      name: 'Fine',
      panels: [panelFor(ctx.project.id)],
    });
    expect(res.statusCode).toBe(201);
  });

  it('update refuses a non-metrics panel pointing at a foreign project and keeps the old panels', async () => {
    const other = await createTestContext();
    const created = await send('POST', '/api/v1/dashboards', {
      organizationId: ctx.organization.id,
      name: 'Keep',
      panels: [makePanel()],
    });
    const { dashboard } = JSON.parse(created.payload);
    const res = await send('PUT', `/api/v1/dashboards/${dashboard.id}?organizationId=${ctx.organization.id}`, {
      panels: [panelFor(other.project.id)],
    });
    expect(res.statusCode).toBe(400);
    const { db } = await import('../../../database/index.js');
    const row = await db.selectFrom('custom_dashboards').select('panels').where('id', '=', dashboard.id).executeTakeFirstOrThrow();
    expect(JSON.stringify(row.panels)).not.toContain(other.project.id);
  });

  it('import-yaml refuses a non-metrics panel pointing at a foreign project, writing nothing', async () => {
    const other = await createTestContext();
    const yaml = [
      'name: Imported',
      'schema_version: 1',
      'panels:',
      '  - id: p1',
      '    layout: { x: 0, y: 0, w: 4, h: 3 }',
      '    config:',
      '      type: time_series',
      '      title: Logs',
      '      source: logs',
      `      projectId: ${other.project.id}`,
      '      interval: 24h',
      '      levels: [info]',
      '      service: null',
      '',
    ].join('\n');
    const res = await send('POST', '/api/v1/dashboards/import-yaml', { organizationId: ctx.organization.id, yaml });
    expect(res.statusCode).toBe(400);
    expect(await dashboardCount(ctx.organization.id)).toBe(0);
  });

  it('duplicate copies stored panels as they are, even with a stale project reference', async () => {
    const { db } = await import('../../../database/index.js');
    const other = await createTestContext();
    const src = await db
      .insertInto('custom_dashboards')
      .values({
        organization_id: ctx.organization.id,
        created_by: ctx.user.id,
        name: 'Legacy',
        schema_version: 2,
        panels: JSON.stringify([panelFor(other.project.id)]) as never,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const res = await send('POST', `/api/v1/dashboards/${src.id}/duplicate?organizationId=${ctx.organization.id}`, {});
    expect(res.statusCode).toBe(201);
    expect(await dashboardCount(ctx.organization.id)).toBe(2);
  });
});

describe('dashboards that already hold stale panel project references', () => {
  const send = (method: 'POST' | 'PUT', url: string, payload: Record<string, unknown>) =>
    app.inject({ method, url, headers: authHeaders(authToken), payload });

  const panelFor = (id: string, projectId: string | null, x = 0) => ({
    ...makePanel(id),
    layout: { x, y: 0, w: 4, h: 3 },
    config: { ...makePanel().config, projectId },
  });

  let foreign: Awaited<ReturnType<typeof createTestContext>>;
  let deletedProjectId: string;
  let dashboardId: string;
  let stale: ReturnType<typeof panelFor>[];
  let good: ReturnType<typeof panelFor>;

  beforeEach(async () => {
    const { db } = await import('../../../database/index.js');
    const { createTestProject } = await import('../../helpers/factories.js');
    foreign = await createTestContext();
    const doomed = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    await db.updateTable('projects').set({ deleted_at: new Date() }).where('id', '=', doomed.id).execute();
    deletedProjectId = doomed.id;
    stale = [panelFor('stale-foreign', foreign.project.id, 4), panelFor('stale-deleted', deletedProjectId, 8)];
    good = panelFor('good', ctx.project.id, 0);
    const row = await db
      .insertInto('custom_dashboards')
      .values({
        organization_id: ctx.organization.id,
        created_by: ctx.user.id,
        name: 'Legacy',
        schema_version: 2,
        panels: JSON.stringify([good, ...stale]) as never,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    dashboardId = row.id;
  });

  const put = (payload: Record<string, unknown>) =>
    send('PUT', `/api/v1/dashboards/${dashboardId}?organizationId=${ctx.organization.id}`, payload);

  it('can be renamed', async () => {
    const res = await put({ name: 'Renamed' });
    expect(res.statusCode).toBe(200);
  });

  it('can have another panel moved while sending the whole array', async () => {
    const moved = { ...good, layout: { ...good.layout, y: 5 } };
    const res = await put({ panels: [moved, ...stale] });
    expect(res.statusCode).toBe(200);
  });

  it('can get a new valid panel added', async () => {
    const res = await put({ panels: [good, ...stale, panelFor('fresh', ctx.project.id, 0)] });
    expect(res.statusCode).toBe(200);
  });

  it('can have the stale panels removed, one at a time', async () => {
    const first = await put({ panels: [good, stale[1]] });
    expect(first.statusCode).toBe(200);
    const second = await put({ panels: [good] });
    expect(second.statusCode).toBe(200);
  });

  it('can be duplicated', async () => {
    const res = await send('POST', `/api/v1/dashboards/${dashboardId}/duplicate?organizationId=${ctx.organization.id}`, {});
    expect(res.statusCode).toBe(201);
  });

  it('still refuses a NEW panel pointing at a foreign or soft-deleted project on update', async () => {
    for (const bad of [foreign.project.id, deletedProjectId]) {
      const res = await put({ panels: [good, ...stale, panelFor('new-bad', bad, 0)] });
      expect(res.statusCode).toBe(400);
    }
  });

  it('refuses changing an existing valid panel to a foreign project', async () => {
    const res = await put({ panels: [panelFor('good', foreign.project.id, 0), ...stale] });
    expect(res.statusCode).toBe(400);
  });

  it('addPanel refuses a foreign or soft-deleted project for a non-metrics panel, and accepts a valid one', async () => {
    for (const bad of [foreign.project.id, deletedProjectId]) {
      const res = await send('POST', `/api/v1/dashboards/${dashboardId}/panels?organizationId=${ctx.organization.id}`, {
        organizationId: ctx.organization.id,
        config: panelFor('x', bad).config,
      });
      expect(res.statusCode).toBe(400);
    }
    const ok = await send('POST', `/api/v1/dashboards/${dashboardId}/panels?organizationId=${ctx.organization.id}`, {
      organizationId: ctx.organization.id,
      config: panelFor('x', ctx.project.id).config,
    });
    expect(ok.statusCode).toBe(201);
  });
});
