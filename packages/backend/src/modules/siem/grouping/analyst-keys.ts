/**
 * What closing, reopening and "false positive" mean for the grouping keys of
 * an incident. Called inside the transaction that changes its status.
 */
import { sql } from 'kysely';
import { IncidentError } from '../../incidents/types.js';
import { SOURCE_COLUMNS, sourceIdOf, sourceIdSql } from '../detection-source.js';
import { entitiesOf } from './entity.js';
import { groupingKey } from './key.js';
import { giveKey, isActive, liveKeys, lockName, type Scope, type Trx } from './store.js';
import { MUTE_MS } from './thresholds.js';

/** Every key the incidents hold or held, by project. */
async function keysOf(trx: Trx, organizationId: string, incidentIds: string[]): Promise<{ scope: Scope; keys: string[] }[]> {
  const rows = await trx
    .selectFrom('incident_grouping_keys')
    .select(['project_id', 'grouping_key'])
    .distinct()
    .where('organization_id', '=', organizationId)
    .where('incident_id', 'in', incidentIds)
    .execute();
  const byProject = new Map<string | null, string[]>();
  for (const row of rows) byProject.set(row.project_id, [...(byProject.get(row.project_id) ?? []), row.grouping_key]);
  return [...byProject].map(([projectId, keys]) => ({ scope: { organizationId, projectId }, keys }));
}

/** Names of their locks, to take before the rows of the incidents (see the lock order in store.ts). */
export async function keyLocksOf(trx: Trx, organizationId: string, incidentIds: string[]): Promise<string[]> {
  const held = await keysOf(trx, organizationId, incidentIds);
  return held.flatMap(({ scope, keys }) => keys.map((key) => lockName(scope, key)));
}

/**
 * A reopened incident takes its keys back, unless a newer active one has them:
 * two active incidents for one attacker are never allowed.
 */
export async function takeKeysBack(trx: Trx, organizationId: string, incidentId: string): Promise<void> {
  const held = await keysOf(trx, organizationId, [incidentId]);
  for (const { scope, keys } of held) {
    for (const live of (await liveKeys(trx, scope, keys)).values()) {
      if (live.incident_id === incidentId || !live.incident_status || !isActive(live.incident_status)) continue;
      const newer = await trx
        .selectFrom('incidents')
        .select(['id', 'title'])
        .where('id', '=', live.incident_id)
        .where('organization_id', '=', organizationId)
        .executeTakeFirstOrThrow();
      throw new IncidentError(
        'key_in_use',
        'A newer incident is already open for the same activity. Merge the two instead of reopening this one.',
        { conflictingIncident: newer }
      );
    }
  }
  const now = new Date();
  for (const { scope, keys } of held) {
    for (const key of keys) {
      await giveKey(trx, scope, key, incidentId, { created: now, lastDetection: now, byAnalyst: true });
      // Taking this one back lifts its own silence, not that of another false positive.
      await silenceOfOthers(trx, scope, key, incidentId);
    }
  }
}

/** Silences a key again for what other incidents, still false positives, silenced on it. */
async function silenceOfOthers(trx: Trx, scope: Scope, key: string, incidentId: string): Promise<void> {
  const since = new Date(Date.now() - MUTE_MS);
  const { rows } = await sql<{ rules: string[] | null; marked: Date | null }>`
    SELECT array_agg(DISTINCT ${sourceIdSql('d')}) AS rules, max(h.created_at) AS marked
    FROM incident_grouping_keys k
    JOIN incidents i ON i.id = k.incident_id AND i.status = 'false_positive'
    JOIN incident_history h ON h.incident_id = i.id AND h.action = 'status_change'
      AND h.new_value = 'false_positive' AND h.created_at > ${since}
    JOIN detection_events d ON d.incident_id = i.id AND d.organization_id = i.organization_id
    WHERE k.organization_id = ${scope.organizationId} AND k.project_id IS NOT DISTINCT FROM ${scope.projectId}
      AND k.grouping_key = ${key} AND k.incident_id <> ${incidentId}
  `.execute(trx);
  const { rules, marked } = rows[0];
  if (!rules?.length || !marked) return;
  await trx
    .updateTable('incident_grouping_keys')
    .set({ muted_until: new Date(new Date(marked).getTime() + MUTE_MS), muted_rule_ids: rules })
    .where('organization_id', '=', scope.organizationId)
    .where('incident_id', '=', incidentId)
    .where('grouping_key', '=', key)
    .where('released_at', 'is', null)
    .execute();
}

/**
 * False positive: for a day the rules of the incident open nothing for its
 * keys. A campaign silences only the addresses, users and hosts it already
 * holds (mutedWithCampaign in group.ts).
 */
export async function muteKeys(trx: Trx, organizationId: string, incidentId: string): Promise<void> {
  const until = new Date(Date.now() + MUTE_MS);
  const muted = await trx
    .updateTable('incident_grouping_keys')
    .set({
      muted_until: until,
      // Added to what another false positive still silences here (null = every rule), never in its place.
      muted_rule_ids: sql`CASE
        WHEN muted_until > now() AND muted_rule_ids IS NULL THEN NULL
        ELSE ARRAY(
          SELECT ${sourceIdSql()} FROM detection_events
          WHERE organization_id = ${organizationId} AND incident_id = ${incidentId}
          UNION
          SELECT unnest(muted_rule_ids) WHERE muted_until > now()
        )
      END` as never,
    })
    .where('organization_id', '=', organizationId)
    .where('incident_id', '=', incidentId)
    .where('released_at', 'is', null)
    .executeTakeFirst();
  await muteWhatTheScoreAdded(trx, organizationId, incidentId, until);
  if (Number(muted.numUpdatedRows) > 0) return;
  const held = await keysOf(trx, organizationId, [incidentId]);
  if (held.length === 0) await muteOldIncident(trx, organizationId, incidentId, until);
}

const OLD_DETECTIONS = 1_000;
const OLD_KEYS = 200;

/** An incident from before 1.10 has no keys: they are read from its detections. */
async function muteOldIncident(trx: Trx, organizationId: string, incidentId: string, until: Date): Promise<void> {
  const rows = await trx
    .selectFrom('detection_events')
    .select(['project_id', 'service', 'log_message', 'matched_fields', ...SOURCE_COLUMNS])
    .where('organization_id', '=', organizationId)
    .where('incident_id', '=', incidentId)
    .orderBy('time', 'desc')
    .limit(OLD_DETECTIONS)
    .execute();
  const org = await trx.selectFrom('organizations').select('siem_proxy_ips').where('id', '=', organizationId).executeTakeFirst();
  const context = { proxies: org?.siem_proxy_ips ?? [] };
  const ruleIds = [...new Set(rows.map(sourceIdOf))];
  const byProject = new Map<string | null, Set<string>>();
  let count = 0;
  for (const row of rows) {
    const { primary } = entitiesOf({ service: row.service, message: row.log_message, metadata: row.matched_fields ?? undefined }, context);
    const keys = byProject.get(row.project_id) ?? new Set();
    const key = groupingKey(primary, sourceIdOf(row));
    if (keys.has(key) || count >= OLD_KEYS) continue;
    byProject.set(row.project_id, keys.add(key));
    count++;
  }
  for (const [projectId, keys] of byProject) {
    const scope = { organizationId, projectId };
    // A key another incident has is not this one's to silence.
    const taken = await liveKeys(trx, scope, [...keys]);
    const free = [...keys].filter((key) => !taken.has(key));
    if (free.length === 0) continue;
    await trx
      .insertInto('incident_grouping_keys')
      .values(
        free.map((key) => ({
          organization_id: organizationId,
          project_id: projectId,
          grouping_key: key,
          incident_id: incidentId,
          muted_until: until,
          muted_rule_ids: ruleIds,
        }))
      )
      .execute();
  }
}

/**
 * The score adds detections to an incident without giving it their grouping
 * keys. A false positive silences them all the same: each key nobody has an
 * open incident for is kept, silenced, under this one.
 */
async function muteWhatTheScoreAdded(trx: Trx, organizationId: string, incidentId: string, until: Date): Promise<void> {
  const { rows } = await sql<{ project_id: string | null; grouping_key: string; rules: string[] }>`
    SELECT d.project_id, d.grouping_key, array_agg(DISTINCT ${sourceIdSql('d')}) AS rules
    FROM detection_events d
    WHERE d.organization_id = ${organizationId} AND d.incident_id = ${incidentId} AND d.grouping_key IS NOT NULL
      AND EXISTS (SELECT 1 FROM incident_history h WHERE h.incident_id = ${incidentId} AND h.metadata ->> 'reason' = 'risk_score')
      AND NOT EXISTS (
        SELECT 1 FROM incident_grouping_keys k
        LEFT JOIN incidents i ON i.id = k.incident_id
        WHERE k.organization_id = d.organization_id AND k.project_id IS NOT DISTINCT FROM d.project_id
          AND k.grouping_key = d.grouping_key AND k.released_at IS NULL
          AND (k.incident_id = ${incidentId} OR i.status IN ('open', 'investigating')))
    GROUP BY d.project_id, d.grouping_key
  `.execute(trx);
  for (const row of rows) {
    const scope = { organizationId, projectId: row.project_id };
    const now = new Date();
    const before = (await liveKeys(trx, scope, [row.grouping_key])).get(row.grouping_key);
    const running = !!before?.muted_until && new Date(before.muted_until) > now;
    const rules = !running
      ? row.rules
      : before.muted_rule_ids === null
        ? null
        : [...new Set([...before.muted_rule_ids, ...row.rules])];
    await giveKey(trx, scope, row.grouping_key, incidentId, { created: now, lastDetection: now, byAnalyst: false });
    await trx
      .updateTable('incident_grouping_keys')
      .set({ muted_until: until, muted_rule_ids: rules })
      .where('organization_id', '=', organizationId)
      .where('incident_id', '=', incidentId)
      .where('grouping_key', '=', row.grouping_key)
      .where('released_at', 'is', null)
      .execute();
  }
}
