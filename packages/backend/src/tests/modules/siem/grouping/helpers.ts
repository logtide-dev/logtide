import crypto from 'crypto';
import { sql } from 'kysely';
import { vi } from 'vitest';
import type { Severity } from '@logtide/shared';
import { db } from '../../../../database/index.js';
import { entitiesOf, type EntityContext } from '../../../../modules/siem/grouping/entity.js';
import { recordDetections } from '../../../../modules/siem/grouping/record.js';
import { createTestContext, createTestSigmaRule } from '../../../helpers/factories.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export async function setup() {
  const ctx = await createTestContext();
  const orgId = ctx.organization.id;
  const projectId = ctx.project.id;
  return {
    ...ctx,
    orgId,
    projectId,
    rule: (level: Severity = 'high', title = `Rule ${crypto.randomUUID().slice(0, 8)}`) =>
      createTestSigmaRule({ organizationId: orgId, projectId, level, title, logsource: {} }),
  };
}
export type Setup = Awaited<ReturnType<typeof setup>>;
export type Rule = Awaited<ReturnType<Setup['rule']>>;

export interface Hit {
  rule: Rule;
  ip?: string;
  metadata?: Record<string, unknown>;
  service?: string;
  message?: string;
  traceId?: string;
  logTime?: Date;
  severity?: Severity;
}

/** Stores detections like the Sigma job does, without grouping them. */
export async function record(
  s: { orgId: string; projectId: string | null },
  hits: Hit[],
  opts: { ago?: number; context?: EntityContext } = {}
): Promise<string[]> {
  const logs = hits.map((h) => ({
    id: crypto.randomUUID(),
    service: h.service ?? 'api',
    level: 'error',
    message: h.message ?? 'something happened',
    metadata: { ...(h.ip && { client_ip: h.ip }), ...h.metadata },
    trace_id: h.traceId,
    time: h.logTime ?? new Date(),
  }));
  const { ids } = await recordDetections({
    organizationId: s.orgId,
    projectId: s.projectId,
    logs,
    matches: hits.map((h, logIndex) => ({
      logIndex,
      sigmaRuleId: h.rule.id,
      ruleTitle: h.rule.title!,
      ruleLevel: h.severity ?? h.rule.level!,
    })),
    entities: (match) => entitiesOf(logs[match.logIndex], opts.context ?? { proxies: [] }),
  });
  if (opts.ago) {
    // Stored again rather than updated: a row cannot move to another week of the
    // table, and every Thursday "an hour ago" can be last week.
    await sql`
      WITH moved AS (
        DELETE FROM detection_events
        WHERE organization_id = ${s.orgId} AND id = ANY(${ids as string[]}::uuid[])
        RETURNING *
      )
      INSERT INTO detection_events
      SELECT r.*
      FROM moved, jsonb_populate_record(
        NULL::detection_events,
        to_jsonb(moved) || jsonb_build_object('time', ${new Date(Date.now() - opts.ago)}::timestamptz)
      ) r
    `.execute(db);
  }
  return ids as string[];
}

export const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

export const incidentsOf = (orgId: string) =>
  db.selectFrom('incidents').selectAll().where('organization_id', '=', orgId).orderBy('created_at').orderBy('id').execute();

/** What rules and detectors in test found. */
export const testDetectionsOf = (orgId: string) =>
  db.selectFrom('test_detections').selectAll().where('organization_id', '=', orgId).execute();

export const detectionsOf = (orgId: string) =>
  db.selectFrom('detection_events').selectAll().where('organization_id', '=', orgId).orderBy('time').execute();

export const liveKeyRows = (orgId: string) =>
  db.selectFrom('incident_grouping_keys').selectAll().where('organization_id', '=', orgId).where('released_at', 'is', null).execute();

/** Moves an incident and its detections back in time. */
export async function age(orgId: string, incidentId: string, by: { created?: number; lastEvent?: number }) {
  const set = {
    ...(by.created && { created_at: new Date(Date.now() - by.created) }),
    ...(by.lastEvent && { last_event_at: new Date(Date.now() - by.lastEvent) }),
  };
  await db.updateTable('incidents').set(set).where('id', '=', incidentId).where('organization_id', '=', orgId).execute();
  await db
    .updateTable('incident_grouping_keys')
    .set({
      ...(by.created && { created_at: new Date(Date.now() - by.created) }),
      ...(by.lastEvent && { last_detection_at: new Date(Date.now() - by.lastEvent) }),
    })
    .where('incident_id', '=', incidentId)
    .where('organization_id', '=', orgId)
    .execute();
}

/** What must hold after anything: no detection lost, stateless or pointing nowhere, counts right, one incident per key. */
export async function invariants(orgId: string, expected?: number): Promise<string[]> {
  const problems: string[] = [];
  const [detections, incidents, keys] = await Promise.all([detectionsOf(orgId), incidentsOf(orgId), liveKeyRows(orgId)]);
  const byId = new Map(incidents.map((i) => [i.id, i]));
  if (expected !== undefined && detections.length !== expected) problems.push(`${detections.length} detections, not ${expected}`);
  const counts = new Map<string, number>();
  for (const d of detections) {
    if (d.grouping_state === 'pending') problems.push(`pending: ${d.id}`);
    if (d.grouping_state === null) problems.push(`no state: ${d.id}`);
    if ((d.grouping_state === 'grouped') !== (d.incident_id !== null)) problems.push(`${d.grouping_state} with incident ${d.incident_id}`);
    if (d.incident_id) {
      const incident = byId.get(d.incident_id);
      if (!incident) problems.push(`points nowhere: ${d.id}`);
      else if (incident.merged_into_incident_id) problems.push(`in a merged incident: ${d.id}`);
      counts.set(d.incident_id, (counts.get(d.incident_id) ?? 0) + 1);
    }
  }
  for (const i of incidents) {
    if (i.detection_count !== (counts.get(i.id) ?? 0)) problems.push(`count of ${i.title}: ${i.detection_count}, really ${counts.get(i.id) ?? 0}`);
  }
  const live = new Set<string>();
  for (const k of keys) {
    const name = `${k.project_id}:${k.grouping_key}`;
    if (live.has(name)) problems.push(`two live rows for ${name}`);
    live.add(name);
  }
  return problems;
}

export function quietConsole() {
  vi.spyOn(console, 'log').mockImplementation(() => {});
}
