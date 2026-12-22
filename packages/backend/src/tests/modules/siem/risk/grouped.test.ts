/** The calculation in the database gives the score `scoreAt` gives on the same detections. */
import crypto from 'crypto';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Severity } from '@logtide/shared';
import { db } from '../../../../database/index.js';
import { groupedScore } from '../../../../modules/siem/risk/grouped.js';
import {
  databaseNow,
  entityHistory,
  loadHistory,
  loadKeyFacts,
  loadResets,
  ownKeys,
} from '../../../../modules/siem/risk/history.js';
import { scoreAt } from '../../../../modules/siem/risk/score.js';
import { DAY, HOUR, setup, type Setup } from '../grouping/helpers.js';
import { insertIncident } from '../../incidents/fixtures.js';

const entity = { type: 'host' as const, value: 'web-1' };

/** A repeatable random number in [0, 1). */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

async function scenario(s: Setup, seed: number) {
  const next = random(seed);
  const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)];
  const rules = Array.from({ length: 1 + Math.floor(next() * 8) }, () => crypto.randomUUID());
  const incidents: string[] = [];
  for (const status of ['open', 'investigating', 'resolved', 'false_positive', 'resolved', 'open'] as const) {
    const { id } = await insertIncident({ organizationId: s.orgId, projectId: s.projectId, severity: 'high', title: status });
    await db
      .updateTable('incidents')
      .set({ status, source: 'sigma', ...(status === 'resolved' && { resolved_at: new Date(Date.now() - next() * 6 * DAY) }) })
      .where('id', '=', id)
      .execute();
    // A false positive of some days ago, so that what came after it still counts.
    if (status === 'false_positive') {
      await db
        .updateTable('incident_history')
        .set({ created_at: new Date(Date.now() - 3 * DAY - next() * 4 * DAY) })
        .where('incident_id', '=', id)
        .execute();
    }
    incidents.push(id);
  }
  // In most cases none of them is the host's own, or closings would leave little to compare.
  const ownsSome = next() < 0.4;
  const external = crypto.randomUUID();
  const rows = Array.from({ length: 50 + Math.floor(next() * 250) }, () => {
    // Bursts at the same instant, and ages around the edges of 7 and 14 days.
    const age = pick([next() * 15 * DAY, next() * 2 * DAY, 7 * DAY + (next() - 0.5) * HOUR, 3 * HOUR, 5 * HOUR]);
    const time = new Date(Date.now() - age);
    const incident = next() < 0.35 ? Math.floor(next() * incidents.length) : -1;
    // The first three hold somebody else's detections only: the others may be the host's own.
    const primary = ownsSome && incident >= 3 && next() < 0.3 ? ['host', 'web-1'] : ['ip', '81.2.69.160'];
    const wazuh = next() < 0.1;
    return {
      time,
      log_time: next() < 0.5 ? time : new Date(time.getTime() + (next() - 0.7) * 2 * DAY),
      organization_id: s.orgId,
      project_id: s.projectId,
      sigma_rule_id: wazuh ? null : pick(rules),
      external_rule_id: wazuh ? external : null,
      matched_fields: wazuh ? { wazuh_group: 'syscheck' } : null,
      log_id: crypto.randomUUID(),
      severity: pick(['informational', 'low', 'low', 'medium', 'medium', 'high', 'critical'] as Severity[]),
      rule_title: 'r',
      service: 'api',
      log_level: 'info',
      log_message: 'x',
      category: 'security' as const,
      mitre_tactics: next() < 0.5 ? [pick(['execution', 'persistence', 'Defense Evasion', 'stealth', 'defense_evasion', 'TA0040', 'impact', 'unheard_of'])] : null,
      entities: JSON.stringify([{ type: 'host', value: 'web-1', isPublicIp: false }]),
      primary_entity_type: primary[0] as 'host',
      primary_entity_value: primary[1],
      grouping_state: incident >= 0 ? ('grouped' as const) : ('apart' as const),
      grouping_key: 'rule:x:host:web-1',
      incident_id: incident >= 0 ? incidents[incident] : null,
    };
  });
  await db.insertInto('detection_events').values(rows).execute();
  if (next() < 0.3) {
    await db
      .insertInto('entity_risk_resets')
      .values({ organization_id: s.orgId, project_id: s.projectId, entity_type: 'host', entity_value: 'web-1', reset_at: new Date(Date.now() - next() * 5 * DAY) })
      .execute();
  }
}

describe('score computed in the database', () => {
  it('is the score of the detections, whatever they are', async () => {
    let compared = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const s = await setup();
      await scenario(s, seed);
      const at = await databaseNow(db);
      const since = new Date(at.getTime() - 30 * DAY);
      const rows = await loadHistory(db, { organizationId: s.orgId, projectIds: [s.projectId], entities: [entity], at });
      const keys = await loadKeyFacts(db, s.orgId, ownKeys(entity));
      const resets = await loadResets(db, s.orgId, [entity]);
      const history = entityHistory(s.projectId, entity, rows, keys, resets, since);
      const grouped = (await groupedScore(db, { organizationId: s.orgId, projectId: s.projectId, entity, at, since }))!;
      const shown = scoreAt(history.detections, at, history.resets);
      const opening = scoreAt(history.opening, at, history.resets);
      expect({ seed, ...grouped.shown }).toEqual({ seed, score: shown.score, tactics: shown.tactics, multiplier: shown.multiplier });
      expect({ seed, score: grouped.opening.score }).toEqual({ seed, score: opening.score });
      expect(grouped.opening.critical).toBe(opening.contributions.some((c) => c.severity === 'critical'));
      expect(grouped.terms.reduce((n, t) => n + t.detections, 0)).toBe(shown.contributions.length);
      if (shown.score > 0) compared++;
    }
    expect(compared).toBeGreaterThan(20);
  }, 120_000);

  it('says so when the database does not answer in time', async () => {
    const s = await setup();
    await sql`
      INSERT INTO detection_events (time, organization_id, project_id, sigma_rule_id, log_id, severity, rule_title,
        service, log_level, log_message, category, entities, primary_entity_type, primary_entity_value, grouping_state, grouping_key)
      SELECT now() - make_interval(secs => i), ${s.orgId}, ${s.projectId}, md5('r')::uuid, gen_random_uuid(), 'low', 'r',
        'api', 'info', 'x', 'security', '[{"type":"host","value":"web-1","isPublicIp":false}]'::jsonb, 'host', 'web-1', 'apart', 'k'
      FROM generate_series(1, 50000) i`.execute(db);
    const at = await databaseNow(db);
    const asked = { organizationId: s.orgId, projectId: s.projectId, entity, at, since: new Date(0) };
    expect(await groupedScore(db, { ...asked, timeoutMs: 1 })).toBeNull();
    expect((await groupedScore(db, asked))!.shown.score).toBeGreaterThan(0);
  }, 60_000);
});
