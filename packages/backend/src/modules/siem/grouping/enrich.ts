import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { enrichmentService } from '../enrichment-service.js';

/** A campaign can have thousands: the page shows the first ones. */
const MAX_ENRICHED = 200;

const withoutNulls = <T>(record: Record<string, T | null>) =>
  Object.fromEntries(Object.entries(record).filter(([, value]) => value)) as Record<string, T>;

/** Adds reputation and position of addresses the incident does not have yet. */
export async function enrichIncidentAddresses(
  organizationId: string,
  incidentId: string,
  addresses: string[]
): Promise<void> {
  const incident = await db
    .selectFrom('incidents')
    .select(['ip_reputation', 'geo_data'])
    .where('id', '=', incidentId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  if (!incident) return;
  const known = new Set([...Object.keys(incident.ip_reputation ?? {}), ...Object.keys(incident.geo_data ?? {})]);
  const fresh = addresses.filter((a) => !known.has(a)).slice(0, Math.max(0, MAX_ENRICHED - known.size));
  if (fresh.length === 0) return;

  const reputation = withoutNulls(enrichmentService.checkIpReputationBatch(fresh));
  const geo = withoutNulls(enrichmentService.getGeoIpDataBatch(fresh));
  const hasReputation = Object.keys(reputation).length > 0;
  const hasGeo = Object.keys(geo).length > 0;
  if (!hasReputation && !hasGeo) return;
  const merged = (column: string, added: unknown) =>
    sql`coalesce(${sql.ref(column)}, '{}'::jsonb) || ${JSON.stringify(added)}::jsonb` as never;
  await db
    .updateTable('incidents')
    .set({
      ...(hasReputation && { ip_reputation: merged('ip_reputation', reputation) }),
      ...(hasGeo && { geo_data: merged('geo_data', geo) }),
    })
    .where('id', '=', incidentId)
    .where('organization_id', '=', organizationId)
    .execute();
}
