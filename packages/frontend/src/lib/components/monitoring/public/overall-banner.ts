import type { PublicStatusPage } from '$lib/api/status-page';
import { severityTone, stateTone } from '$lib/utils/severity';

type Overall = PublicStatusPage['overallStatus'];

const BANNERS: Record<Overall, { label: string; tone: () => ReturnType<typeof stateTone> }> = {
  operational: { label: 'All systems operational', tone: () => stateTone('up') },
  degraded: { label: 'Partial system outage', tone: () => severityTone('medium') },
  outage: { label: 'Major system outage', tone: () => stateTone('down') },
  incident: { label: 'Ongoing incident', tone: () => severityTone('medium') },
  maintenance: { label: 'Maintenance in progress', tone: () => severityTone('informational') },
  unknown: { label: 'No status information yet', tone: () => stateTone('unknown') },
};

/** Banner text and colour. A status this build does not know reads neutral, never "operational". */
export function overallBanner(status: string): { label: string; tone: () => ReturnType<typeof stateTone> } {
  return Object.prototype.hasOwnProperty.call(BANNERS, status) ? BANNERS[status as Overall] : BANNERS.unknown;
}
