import type { GroupingOutcome } from './group.js';
import { enrichIncidentAddresses } from './enrich.js';
import { flushNotices } from './notify.js';

/** What follows grouping and may fail without consequences for the detections. */
export async function afterGrouping(
  organizationId: string,
  outcome: Pick<GroupingOutcome, 'opened' | 'updated' | 'addresses'>
): Promise<void> {
  if (outcome.opened.length === 0 && outcome.updated.length === 0) return;
  for (const [incidentId, addresses] of outcome.addresses) {
    try {
      await enrichIncidentAddresses(organizationId, incidentId, [...addresses]);
    } catch (error) {
      console.error(`[SiemGrouping] Addresses of incident ${incidentId} not enriched:`, error);
    }
  }
  try {
    await flushNotices(organizationId);
  } catch (error) {
    console.error('[SiemGrouping] Notices left for the recovery job:', error);
  }
}
