import { db } from '../../../../database/index.js';
import { evaluateRisk } from '../../../../modules/siem/risk/open.js';
import { entityDetail } from '../../../../modules/siem/risk/entities.js';
import type { EntityType } from '../../../../modules/siem/risk/types.js';
import { groupDetections } from '../../../../modules/siem/grouping/group.js';
import { DAY, incidentsOf, record, type Hit, type Setup } from '../grouping/helpers.js';

export const IP = '81.2.69.160';

/** Turns the switches on directly, as if a month ago, so that tests can record in the past. */
export async function enable(s: Setup, opts: { entities?: boolean; users?: boolean; since?: Date } = {}) {
  const since = opts.since ?? new Date(Date.now() - 30 * DAY);
  const values = {
    entity_risk_enabled_at: (opts.entities ?? true) ? since : null,
    user_risk_enabled: opts.users ?? false,
    user_risk_enabled_at: opts.users ? since : null,
  };
  await db
    .insertInto('organization_detection_settings')
    .values({ organization_id: s.orgId, ...values })
    .onConflict((oc) => oc.column('organization_id').doUpdateSet(values))
    .execute();
}

/** One job: store, group, score. */
export async function batch(s: Setup, hits: Hit[], opts: Parameters<typeof record>[2] = {}) {
  const ids = await record(s, hits, opts);
  await groupDetections(ids, s.orgId);
  return ids;
}

export const score = async (s: Setup, type: EntityType, value: string) =>
  (await entityDetail({ organizationId: s.orgId, projectId: s.projectId, entity: { type, value }, limit: 1000 }))!;

/** Incidents the score opened. */
export async function riskIncidents(orgId: string) {
  const opened = await db
    .selectFrom('incident_history')
    .innerJoin('incidents', 'incidents.id', 'incident_history.incident_id')
    .select('incidents.id')
    .where('incidents.organization_id', '=', orgId)
    .where('incident_history.action', '=', 'created')
    .where((eb) => eb(eb.ref('incident_history.metadata', '->>').key('reason'), '=', 'risk_score'))
    .execute();
  const ids = new Set(opened.map((o) => o.id));
  return (await incidentsOf(orgId)).filter((i) => ids.has(i.id));
}

export const riskKeys = (orgId: string) =>
  db
    .selectFrom('incident_grouping_keys')
    .select(['grouping_key', 'incident_id'])
    .where('organization_id', '=', orgId)
    .where('grouping_key', 'like', 'risk:%')
    .where('released_at', 'is', null)
    .orderBy('grouping_key')
    .execute();

export { evaluateRisk };
