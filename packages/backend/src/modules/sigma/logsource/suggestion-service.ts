/** Propose mappings for the services that sent logs in the last week. */

import type { ServiceActivity } from '@logtide/reservoir';
import { reservoir } from '../../../database/reservoir.js';
import { impactProjectIds } from './impact.js';
import { loadMappingRows } from './mapping-service.js';
import { patternMatcher } from './resolver.js';
import { FACTS_WINDOW_MS, loadKnownKeys, MAX_SERVICES, readService, SAMPLE_MINUTES, type FactLogs } from './service-facts.js';
import { suggestByName, suggestForService, type ServiceSuggestion } from './suggestions.js';

/** What the page may wait for, all together. */
export const SUGGESTIONS_BUDGET_MS = 10_000;
/** Services unknown by name whose fields are looked at. */
const MAX_FIELD_LOOKUPS = 50;
const SAMPLE = 100;
const CONCURRENCY = 5;

export interface MappingSuggestion extends ServiceSuggestion {
  service: string;
}

/** The result, or null when it is not there in time. */
async function until<T>(deadline: number, work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
  });
  // A failure after the time is up has nobody left to hear it.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface SuggestionList {
  suggestions: MappingSuggestion[];
  /** False when the time ran out, or a service could not be read: more may follow. */
  complete: boolean;
}

/**
 * Names say most of it. For the others the fields already known from "can it
 * match" are used, and only what is left is read, within SUGGESTIONS_BUDGET_MS.
 */
export async function listSuggestions(
  organizationId: string,
  projectId?: string,
  options: { budgetMs?: number; logs?: FactLogs } = {}
): Promise<SuggestionList> {
  const { budgetMs = SUGGESTIONS_BUDGET_MS, logs = reservoir } = options;
  const deadline = Date.now() + budgetMs;
  const projectIds = await impactProjectIds(organizationId, projectId);
  if (projectIds.length === 0) return { suggestions: [], complete: true };

  const keys = await loadKnownKeys(organizationId, projectIds);
  const to = new Date();
  const from = new Date(to.getTime() - FACTS_WINDOW_MS);
  let complete = true;
  let active: ServiceActivity[] = [];
  try {
    const activity = await until(
      deadline,
      logs.getServiceActivity({ projectId: projectIds, from, to, minutes: SAMPLE_MINUTES, limit: MAX_SERVICES })
    );
    active = activity?.services ?? [];
    complete = activity?.complete ?? false;
  } catch (error) {
    console.warn('[SigmaSuggestions] Services of organization %s not listed, the known ones are used:', organizationId, error);
    complete = false;
  }
  const services = [...new Set([...active.map((s) => s.service), ...keys.keys()])].sort();

  const unread = active.filter((s) => !keys.has(s.service) && !suggestByName(s.service));
  const looked = unread.slice(0, MAX_FIELD_LOOKUPS);
  if (looked.length < unread.length) complete = false;
  let next = 0;
  const worker = async () => {
    while (next < looked.length) {
      if (Date.now() >= deadline) {
        complete = false;
        return;
      }
      const service = looked[next++];
      try {
        const facts = await readService(projectIds, service, { logs, depth: 3, sampleLogs: SAMPLE, values: false });
        keys.set(service.service, facts.keys);
      } catch (error) {
        console.warn('[SigmaSuggestions] Service %s could not be read:', service.service, error);
        complete = false;
      }
    }
  };
  // A read still running then ends by itself, nobody waits for it.
  const finished = await until(deadline, Promise.all(Array.from({ length: CONCURRENCY }, worker)));
  if (!finished) complete = false;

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
  return { suggestions, complete };
}
