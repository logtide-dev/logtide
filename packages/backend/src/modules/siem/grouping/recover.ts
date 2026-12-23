import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { groupDetections } from './group.js';
import { afterGrouping } from './after.js';
import { flushNotices } from './notify.js';
import { sweepRisk } from '../risk/open.js';
import { leftBacklogs, linkBacklog } from './backlog.js';
import { DAY_MS } from './thresholds.js';
import { adoptStateless } from './adopt.js';

/** Younger ones still belong to the job that stored them. */
const LEFT_BEHIND_AFTER_MS = 60_000;
const PAGE = 500;
/** Time one run spends linking old detections: the next one is five minutes away. */
const BACKLOG_MS = 120_000;

/**
 * Groups the detections a crash left `pending` and sends the notices left
 * waiting. Detections from before the upgrade have no state and are not read,
 * except the ones of its last minutes (adopt.ts).
 */
export async function recoverPending(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - LEFT_BEHIND_AFTER_MS);
  try {
    await adoptStateless(before);
  } catch (error) {
    console.error('[SiemGrouping] Detections without a state left for the next run:', error);
  }
  // tenant-scope-ok: finds the organizations with work, each one is then handled on its own
  const orgs = await sql<{ organization_id: string }>`
    SELECT DISTINCT d.organization_id
    FROM detection_events d JOIN organizations o ON o.id = d.organization_id AND o.deleted_at IS NULL
    WHERE d.grouping_state = 'pending' AND d.time < ${before}
  `.execute(db);

  let recovered = 0;
  for (const { organization_id: organizationId } of orgs.rows) {
    try {
      recovered += await recoverOrganization(organizationId, before);
    } catch (error) {
      console.error(`[SiemGrouping] Detections of organization ${organizationId} left for the next run:`, error);
    }
  }

  const until = Date.now() + BACKLOG_MS;
  for (const backlog of await leftBacklogs(new Date(now.getTime() - 7 * DAY_MS))) {
    try {
      await linkBacklog(backlog, until);
    } catch (error) {
      console.error('[SiemGrouping] Older detections left for the next run:', error);
    }
  }

  // What waits is sent first: looking at the scores again can take a while.
  await flushWaiting(now);
  for (const { organizationId, outcome } of await sweepRisk(before)) await afterGrouping(organizationId, outcome);
  await flushWaiting(now);
  return recovered;
}

async function flushWaiting(now: Date): Promise<void> {
  const waiting = await sql<{ organization_id: string }>`
    SELECT DISTINCT organization_id FROM incidents WHERE pending_notice IS NOT NULL
  `.execute(db);
  for (const { organization_id: organizationId } of waiting.rows) {
    try {
      await flushNotices(organizationId, now);
    } catch (error) {
      console.error(`[SiemGrouping] Notices of organization ${organizationId} left for the next run:`, error);
    }
  }
}

async function recoverOrganization(organizationId: string, before: Date): Promise<number> {
  let recovered = 0;
  // Linked by a worker of an older version, which knows no states: nothing to decide.
  await db
    .updateTable('detection_events')
    .set({ grouping_state: 'grouped' })
    .where('organization_id', '=', organizationId)
    .where('grouping_state', '=', 'pending')
    .where('incident_id', 'is not', null)
    .where('time', '<', before)
    .execute();
  const failed: string[] = [];
  for (;;) {
    const page = await db
      .selectFrom('detection_events')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('grouping_state', '=', 'pending')
      .where('time', '<', before)
      .where('id', '!=', sql<string>`ALL(${failed}::uuid[])`)
      .orderBy('time')
      .limit(PAGE)
      .execute();
    if (page.length === 0) return recovered;
    const ids = page.map((r) => r.id);
    const outcome = await groupDetections(ids, organizationId);
    await afterGrouping(organizationId, outcome);
    // Whatever is still pending is not looked at twice in one run, for any reason.
    const still = await db
      .selectFrom('detection_events')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('grouping_state', '=', 'pending')
      .where('id', '=', sql<string>`ANY(${ids}::uuid[])`)
      .execute();
    failed.push(...still.map((r) => r.id));
    recovered += ids.length - still.length;
    // Nothing moves (database trouble): the next run tries again.
    if (still.length === ids.length) return recovered;
  }
}
