import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { reservoir, reservoirReady } from '../../../database/reservoir.js';
import { build } from '../../../server.js';
import { capabilities, quotaFlagCache } from '../../../capabilities/index.js';
import { receiversService } from '../../../modules/receivers/service.js';
import { createTestApiKey, createTestContext } from '../../helpers/factories.js';

const CODE = 'capability.organization.active.denied';
const nowNs = () => String(Date.now() * 1_000_000);

const otlp = {
  logs: {
    url: '/v1/otlp/logs',
    rejectedKey: 'rejectedLogRecords',
    payload: {
      resourceLogs: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'svc' } }] },
          scopeLogs: [{ logRecords: [{ timeUnixNano: nowNs(), severityNumber: 9, body: { stringValue: 'x' } }] }],
        },
      ],
    },
  },
  traces: {
    url: '/v1/otlp/traces',
    rejectedKey: 'rejectedSpans',
    payload: {
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'svc' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '00000000000000000000000000000001',
                  spanId: '0000000000000001',
                  name: 'op',
                  kind: 1,
                  startTimeUnixNano: nowNs(),
                  endTimeUnixNano: nowNs(),
                },
              ],
            },
          ],
        },
      ],
    },
  },
  metrics: {
    url: '/v1/otlp/metrics',
    rejectedKey: 'rejectedDataPoints',
    payload: {
      resourceMetrics: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'svc' } }] },
          scopeMetrics: [{ metrics: [{ name: 'm', gauge: { dataPoints: [{ timeUnixNano: nowNs(), asDouble: 1 }] } }] }],
        },
      ],
    },
  },
};

describe('organization.active gates every ingestion path', () => {
  let app: FastifyInstance;
  let orgId: string;
  let projectId: string;
  let apiKey: string;
  let otherApiKey: string;
  let ingestLogs: ReturnType<typeof vi.spyOn>;
  let ingestSpans: ReturnType<typeof vi.spyOn>;
  let ingestMetrics: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    await reservoirReady;
    app = await build({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function setActive(id: string, enabled: boolean | null) {
    await db.deleteFrom('organization_entitlements').where('organization_id', '=', id).execute();
    if (enabled !== null) {
      await db
        .insertInto('organization_entitlements')
        .values({ organization_id: id, capability: 'organization.active', enabled, limit_value: null })
        .execute();
    }
    capabilities.invalidate(id);
  }

  beforeEach(async () => {
    quotaFlagCache.clear();
    const ctx = await createTestContext();
    orgId = ctx.organization.id;
    projectId = ctx.project.id;
    apiKey = (await createTestApiKey({ projectId })).plainKey;
    const other = await createTestContext();
    otherApiKey = (await createTestApiKey({ projectId: other.project.id })).plainKey;
    ingestLogs = vi.spyOn(reservoir, 'ingestReturning');
    ingestSpans = vi.spyOn(reservoir, 'ingestSpans');
    ingestMetrics = vi.spyOn(reservoir, 'ingestMetrics');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const postJson = (url: string, key: string, payload: unknown) =>
    app.inject({
      method: 'POST',
      url,
      headers: { 'x-api-key': key, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    });

  const rest = {
    batch: () => postJson('/api/v1/ingest', apiKey, { logs: [{ service: 's', level: 'info', message: 'm' }] }),
    array: () => postJson('/api/v1/ingest', apiKey, [{ service: 's', level: 'info', message: 'm' }]),
    single: () => postJson('/api/v1/ingest/single', apiKey, { service: 's', level: 'info', message: 'm' }),
  };

  describe('inactive organization', () => {
    beforeEach(async () => {
      await setActive(orgId, false);
    });

    for (const [name, call] of Object.entries(rest)) {
      it(`REST ${name} is rejected with the capability code and stores nothing`, async () => {
        const res = await call();
        expect(res.statusCode).toBe(403);
        expect(res.json().code).toBe(CODE);
        expect(ingestLogs).not.toHaveBeenCalled();
      });
    }

    for (const [signal, b] of Object.entries(otlp)) {
      it(`OTLP ${signal} is rejected with 403, the partialSuccess shape and the code`, async () => {
        const res = await postJson(b.url, apiKey, b.payload);
        expect(res.statusCode).toBe(403);
        const body = res.json();
        expect(body.code).toBe(CODE);
        expect(body.partialSuccess[b.rejectedKey]).toBe(-1);
        expect(ingestLogs).not.toHaveBeenCalled();
        expect(ingestSpans).not.toHaveBeenCalled();
        expect(ingestMetrics).not.toHaveBeenCalled();
      });
    }

    it('the receiver endpoint is rejected and records no event', async () => {
      const created = await receiversService.createReceiver({ projectId, name: 'in', adapterType: 'generic' });
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/receivers/${created.id}/${created.token}`,
        payload: { msg: 'hello' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe(CODE);
      const events = await db.selectFrom('receiver_events').select('id').where('receiver_id', '=', created.id).execute();
      expect(events).toHaveLength(0);
    });

    it('another organization is unaffected', async () => {
      const res = await postJson('/api/v1/ingest', otherApiKey, { logs: [{ service: 's', level: 'info', message: 'm' }] });
      expect(res.statusCode).toBe(200);
      expect(ingestLogs).toHaveBeenCalled();
    });

    it('accepts again once reactivated', async () => {
      await setActive(orgId, true);
      const res = await rest.batch();
      expect(res.statusCode).toBe(200);
    });
  });

  describe('active organization', () => {
    it('REST ingestion works with no entitlement row (default)', async () => {
      for (const call of Object.values(rest)) {
        const res = await call();
        expect(res.statusCode).toBe(200);
      }
    });

    it('OTLP ingestion works with an explicit enabled row', async () => {
      await setActive(orgId, true);
      for (const [signal, b] of Object.entries(otlp)) {
        const res = await postJson(b.url, apiKey, b.payload);
        expect(res.statusCode, signal).toBe(200);
      }
    });

    it('a receiver event is accepted', async () => {
      const created = await receiversService.createReceiver({ projectId, name: 'in', adapterType: 'generic' });
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/receivers/${created.id}/${created.token}`,
        payload: { msg: 'hello' },
      });
      expect(res.statusCode).toBe(202);
    });
  });
});
