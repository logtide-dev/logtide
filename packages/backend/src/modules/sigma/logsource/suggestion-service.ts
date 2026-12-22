/** Propose mappings for the services that sent logs in the last week. */

import { reservoir } from '../../../database/reservoir.js';
import { impactProjectIds, IMPACT_WINDOW_MS } from './impact.js';
import { loadMappingRows } from './mapping-service.js';
import { patternMatcher } from './resolver.js';
import { suggestByName, suggestForService, type ServiceSuggestion } from './suggestions.js';

const MAX_SERVICES = 1000;
/** Services unknown by name whose fields are looked at. */
const MAX_FIELD_LOOKUPS = 50;
const SAMPLE = 100;
const CONCURRENCY = 5;

export interface MappingSuggestion extends ServiceSuggestion {
  service: string;
}

export async function listSuggestions(organizationId: string, projectId?: string): Promise<MappingSuggestion[]> {
  const projectIds = await impactProjectIds(organizationId, projectId);
  if (projectIds.length === 0) return [];
  const to = new Date();
  const from = new Date(to.getTime() - IMPACT_WINDOW_MS);
  const services = (await reservoir.distinct({ field: 'service', projectId: projectIds, from, to, limit: MAX_SERVICES }))
    .values.sort();

  const unknown = services.filter((s) => !suggestByName(s)).slice(0, MAX_FIELD_LOOKUPS);
  const keys = new Map<string, string[]>();
  for (let i = 0; i < unknown.length; i += CONCURRENCY) {
    await Promise.all(
      unknown.slice(i, i + CONCURRENCY).map(async (service) => {
        const found = await reservoir.discoverMetadataKeys({
          projectId: projectIds, service, from, to, sampleSize: SAMPLE, depth: 3,
        });
        keys.set(service, found.map((k) => k.key));
      })
    );
  }

  const mappings = await loadMappingRows(organizationId, projectId);
  const suggestions: MappingSuggestion[] = [];
  for (const service of services) {
    const suggestion = suggestForService(service, keys.get(service) ?? []);
    if (!suggestion) continue;
    const own = mappings.filter((m) => patternMatcher(m.servicePattern)(service));
    const targets = suggestion.targets.filter(
      (t) => !own.some((m) =>
        (t.product ?? null) === m.product && (t.category ?? null) === m.category && (t.service ?? null) === m.service)
    );
    if (targets.length > 0) suggestions.push({ service, ...suggestion, targets });
  }
  return suggestions;
}
