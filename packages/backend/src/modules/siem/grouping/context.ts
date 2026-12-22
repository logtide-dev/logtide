import { db } from '../../../database/connection.js';
import { piiMaskingService } from '../../pii-masking/service.js';
import { parseRange } from './address.js';
import type { EntityContext } from './entity.js';

/**
 * What entitiesOf needs to know about an organization. With a masking rule
 * that hashes addresses, the proxies arrive hashed: their tokens are added, and
 * the ones of loopback, which would look like one busy attacker.
 */
export async function loadEntityContext(organizationId: string, projectId: string | null): Promise<EntityContext> {
  const row = await db
    .selectFrom('organizations')
    .select('siem_proxy_ips')
    .where('id', '=', organizationId)
    .executeTakeFirst();
  const proxies = [...(row?.siem_proxy_ips ?? [])];

  if (projectId) {
    try {
      const single = proxies.filter((entry) => !entry.includes('/') && parseRange(entry));
      for (const address of ['127.0.0.1', '::1', ...single]) {
        const token = await piiMaskingService.hashToken(address, organizationId, projectId);
        if (token === null) break;
        proxies.push(token);
      }
    } catch (error) {
      console.error('[SiemGrouping] Masking rules not readable, hashed proxies are not recognized:', error);
    }
  }
  return { proxies, aliases: new Map() };
}
