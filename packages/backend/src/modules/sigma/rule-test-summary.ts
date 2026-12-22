/**
 * What rules did while in test: since when, how often, on which services and
 * how many incidents they would have opened. Read before a rule goes to
 * production. Every query carries the organization id.
 */

import { sql } from 'kysely';
import type { SigmaRuleTestSummary } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { DAY_MS, OPENING_SEVERITIES } from '../siem/grouping/thresholds.js';
import { countWouldBeIncidents } from './would-be-incidents.js';

/** Detections made in test are kept this long (retention policy of migration 108). */
export const TEST_DETECTION_DAYS = 30;
const TOP_SERVICES = 10;
/** Detections read to work out the incidents, for one rule and for each of many. */
const ROWS_ONE = 20_000;
const ROWS_MANY = 2_000;

export async function testSummaries(organizationId: string, ruleIds: string[]): Promise<SigmaRuleTestSummary[]> {
  const ids = [...new Set(ruleIds)];
  if (ids.length === 0) return [];
  const rules = await db
    .selectFrom('sigma_rules')
    .select(['id', 'title', 'state', 'state_changed_at'])
    .where('organization_id', '=', organizationId)
    .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
    .orderBy('title')
    .orderBy('id')
    .execute();

  const oldest = Date.now() - TEST_DETECTION_DAYS * DAY_MS;
  const limit = rules.length === 1 ? ROWS_ONE : ROWS_MANY;
  const summaries: SigmaRuleTestSummary[] = [];
  for (const rule of rules) {
    const since = rule.state === 'test' && rule.state_changed_at ? new Date(rule.state_changed_at) : null;
    const from = new Date(Math.max(oldest, since?.getTime() ?? 0));
    const detections = () =>
      db
        .selectFrom('test_detections')
        .where('organization_id', '=', organizationId)
        .where('sigma_rule_id', '=', rule.id)
        .where('time', '>=', from);

    const [services, rows] = await Promise.all([
      detections()
        .select([
          'service',
          sql<number>`count(*)::int`.as('count'),
          sql<number>`(sum(count(*)) OVER ())::int`.as('total'),
          sql<Date>`max(max(time)) OVER ()`.as('newest'),
        ])
        .groupBy('service')
        .orderBy(sql`count(*)`, 'desc')
        .orderBy('service')
        .limit(TOP_SERVICES)
        .execute(),
      detections()
        .select(['time', 'severity', 'project_id', 'grouping_key'])
        .where('grouping_key', 'is not', null)
        .where('severity', 'in', [...OPENING_SEVERITIES])
        .orderBy('time')
        .orderBy('id')
        .limit(limit + 1)
        .execute(),
    ]);
    summaries.push({
      ruleId: rule.id,
      title: rule.title,
      state: rule.state,
      since: since?.toISOString() ?? null,
      countedFrom: from.toISOString(),
      detections: services[0]?.total ?? 0,
      services: services.map((s) => ({ service: s.service, detections: s.count })),
      lastDetectionAt: services[0] ? new Date(services[0].newest).toISOString() : null,
      incidents: countWouldBeIncidents(
        rows.slice(0, limit).map((r) => ({
          time: new Date(r.time),
          severity: r.severity,
          projectId: r.project_id,
          groupingKey: r.grouping_key!,
        }))
      ),
      incidentsAtLeast: rows.length > limit,
    });
  }
  return summaries;
}
