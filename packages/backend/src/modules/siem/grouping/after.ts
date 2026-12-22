import type { GroupingOutcome } from './group.js';
import { enrichIncidentAddresses } from './enrich.js';
import { flushNotices } from './notify.js';
import { linkBacklog } from './backlog.js';

/** Time a job spends linking old detections; the recovery job does the rest. */
const BACKLOG_MS = 10_000;

/** What follows grouping and may fail without consequences for the detections. */
export async function afterGrouping(
  organizationId: string,
  outcome: Pick<GroupingOutcome, 'opened' | 'updated' | 'addresses'> & Partial<Pick<GroupingOutcome, 'backlog'>>
): Promise<void> {
  if (outcome.opened.length === 0 && outcome.updated.length === 0) return;
  for (const [incidentId, addresses] of outcome.addresses) {
    try {
      await enrichIncidentAddresses(organizationId, incidentId, [...addresses]);
    } catch (error) {
      console.error(`[SiemGrouping] Addresses of incident ${incidentId} not enriched:`, error);
    }
  }
  const tell = () =>
    flushNotices(organizationId).catch((error) => {
      console.error('[SiemGrouping] Notices left for the recovery job:', error);
    });
  await tell();
  const until = Date.now() + BACKLOG_MS;
  for (const backlog of outcome.backlog ?? []) {
    try {
      await linkBacklog(backlog, until);
    } catch (error) {
      console.error('[SiemGrouping] Older detections left for the recovery job:', error);
    }
  }
  // They may have raised the severity people were just told.
  if (outcome.backlog?.length) await tell();
}
