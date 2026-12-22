/**
 * Addresses that look like a proxy in front of many clients. With one of them
 * in the logs every client is blamed on it, until an admin says it is a proxy.
 */
import { sql } from 'kysely';
import type { ProxySuggestion } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { addressMatcher } from './address.js';
import { DAY_MS } from './thresholds.js';

const DAYS = 7;
const SAMPLE = 50_000;
/** Different public clients behind one address, for one nobody knows. */
const CLIENTS = 10;
/** The same for an address of a known provider. */
const CLIENTS_OF_PROVIDER = 2;
const MAX_SUGGESTIONS = 20;

/** Ranges Cloudflare publishes (cloudflare.com/ips). */
const PROVIDERS: Record<string, string[]> = {
  Cloudflare: [
    '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
    '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
    '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22', '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32',
    '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
  ],
};
const RANGES = Object.entries(PROVIDERS).flatMap(([provider, ranges]) =>
  ranges.map((range) => ({ provider, range, matcher: addressMatcher([range]) }))
);

/** An address of a provider that stands in front of many sites and clients. */
export const isProviderAddress = (address: string) => RANGES.some((r) => r.matcher.has(address));

export async function suggestProxies(organizationId: string, known: string[]): Promise<ProxySuggestion[]> {
  const { rows } = await sql<{ address: string; clients: number; detections: number; last: Date }>`
    SELECT d.primary_entity_value AS address, count(DISTINCT e.value)::int AS clients,
      count(DISTINCT d.id)::int AS detections, max(d.time) AS last
    FROM (
      SELECT id, time, entities, primary_entity_value FROM detection_events
      WHERE organization_id = ${organizationId} AND time > ${new Date(Date.now() - DAYS * DAY_MS)}
        AND primary_entity_type = 'ip' AND entities IS NOT NULL
      ORDER BY time DESC LIMIT ${SAMPLE}
    ) d
    CROSS JOIN LATERAL jsonb_to_recordset(d.entities) AS e(type text, value text, "isPublicIp" boolean)
    WHERE e.type = 'ip' AND e."isPublicIp" AND e.value <> d.primary_entity_value AND e.value NOT LIKE '[%'
      AND d.entities @> jsonb_build_array(jsonb_build_object('type', 'ip', 'value', d.primary_entity_value, 'isPublicIp', true))
    GROUP BY 1
    HAVING count(DISTINCT e.value) >= ${CLIENTS_OF_PROVIDER}
    ORDER BY clients DESC
    LIMIT 500`.execute(db);

  const configured = addressMatcher(known);
  const found = new Map<string, ProxySuggestion>();
  for (const row of rows) {
    if (configured.has(row.address)) continue;
    const owner = RANGES.find((r) => r.matcher.has(row.address));
    if (!owner && row.clients < CLIENTS) continue;
    const entry = owner?.range ?? row.address;
    const before = found.get(entry);
    const last = new Date(row.last).toISOString();
    found.set(entry, {
      entry,
      provider: owner?.provider ?? null,
      clients: Math.max(before?.clients ?? 0, row.clients),
      detections: (before?.detections ?? 0) + row.detections,
      lastSeen: before && before.lastSeen > last ? before.lastSeen : last,
    });
  }
  return [...found.values()].sort((a, b) => b.detections - a.detections).slice(0, MAX_SUGGESTIONS);
}
