import { recoverPending } from '../../modules/siem/grouping/recover.js';

/**
 * Every 5 minutes: groups the detections whose Sigma job stopped half way and
 * sends the incident notices still waiting. Grouping itself happens in the
 * Sigma job (modules/siem/grouping), and only of `pending` detections: the
 * ones of quiet rules are stored `apart` and never become part of an incident
 * by themselves.
 */
export async function processIncidentAutoGrouping(_job: unknown): Promise<void> {
  const recovered = await recoverPending();
  if (recovered > 0) console.log(`[IncidentAutoGrouping] Grouped ${recovered} detections left behind`);
}
