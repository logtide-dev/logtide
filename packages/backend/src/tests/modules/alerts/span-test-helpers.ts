import crypto from 'crypto';
import { expect, vi } from 'vitest';
import type { SpanAlertConfig } from '@logtide/shared';
import type { SpanRecord } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { reservoir } from '../../../database/reservoir.js';
import { alertsService } from '../../../modules/alerts/service.js';
import { createTestContext } from '../../helpers/factories.js';

export function spanConfig(o: Partial<SpanAlertConfig> = {}): SpanAlertConfig {
  return {
    measure: 'p95Ms',
    filters: {},
    groupBy: [],
    condition: 'above',
    threshold: 500,
    window: '5m',
    forEvaluations: 1,
    severity: 'high',
    minSpans: 10,
    ...o,
  };
}

export interface SpanSeed {
  service?: string;
  operation?: string;
  at: Date;
  count?: number;
  durationMs?: number;
  error?: boolean;
  weight?: number;
  attributes?: Record<string, unknown>;
}

/** Real spans in the test storage engine, through the reservoir. */
export async function seedSpans(
  scope: { organizationId: string; projectId: string },
  seeds: SpanSeed[]
): Promise<void> {
  const spans: SpanRecord[] = [];
  for (const s of seeds) {
    for (let i = 0; i < (s.count ?? 1); i++) {
      const durationMs = s.durationMs ?? 100;
      spans.push({
        time: s.at,
        spanId: crypto.randomBytes(8).toString('hex'),
        traceId: crypto.randomBytes(16).toString('hex'),
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        serviceName: s.service ?? 'api',
        operationName: s.operation ?? 'GET /users',
        startTime: s.at,
        endTime: new Date(s.at.getTime() + durationMs),
        durationMs,
        kind: 'SERVER',
        statusCode: s.error ? 'ERROR' : 'OK',
        attributes: s.attributes,
        ...(s.weight !== undefined ? { sampleWeight: s.weight } : {}),
      } as SpanRecord);
    }
  }
  for (let i = 0; i < spans.length; i += 1000) await reservoir.ingestSpans(spans.slice(i, i + 1000));
}

/** Every span of the project, on the engine the tests run on (ClickHouse deletes in the background). */
export async function clearSpans(projectId: string): Promise<void> {
  const range = { projectId, from: new Date('2026-12-01T00:00:00.000Z'), to: new Date('2027-01-01T00:00:00.000Z') };
  await reservoir.deleteSpansByTimeRange(range);
  await vi.waitFor(async () => expect((await reservoir.querySpans({ ...range, limit: 1 })).spans).toEqual([]), {
    timeout: 20_000,
    interval: 100,
  });
}

export async function spanRule(
  config: SpanAlertConfig,
  o: { renotifyMinutes?: number | null; name?: string } = {},
  ctx?: Awaited<ReturnType<typeof createTestContext>>
) {
  const context = ctx ?? (await createTestContext());
  const rule = await alertsService.createAlertRule({
    organizationId: context.organization.id,
    projectId: context.project.id,
    name: o.name ?? 'Slow API',
    level: [],
    threshold: 0,
    timeWindow: 0,
    alertType: 'span',
    emailRecipients: [],
    spanConfig: config,
    renotifyMinutes: o.renotifyMinutes ?? null,
  });
  const scope = { organizationId: context.organization.id, projectId: context.project.id };
  return { ...context, rule, scope };
}

export async function ruleInstances(rule: { id: string; organizationId: string }) {
  return db
    .selectFrom('alert_metric_instances')
    .selectAll()
    .where('rule_id', '=', rule.id)
    .where('organization_id', '=', rule.organizationId)
    .orderBy('group_key')
    .execute();
}
