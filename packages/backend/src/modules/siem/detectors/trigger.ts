/**
 * Hands the logs that look like sign-ins to their own queue, so that the Sigma
 * job is not slowed down. Without a travel detector a batch costs one lookup.
 */
import { db } from '../../../database/connection.js';
import { createQueue } from '../../../queue/connection.js';
import { travelConfigSchema } from './travel/config.js';
import { createLogMatcher, type SignInLog } from './travel/signins.js';
import { SIGN_IN_QUEUE } from './travel/queue.js';
import type { SignInBatch } from './travel/service.js';

export { SIGN_IN_QUEUE };

const CACHE_MS = 30_000;
const MAX_CACHED = 10_000;

type Matcher = (logs: SignInLog[]) => Promise<number[]>;
const cache = new Map<string, { until: number; organizationId: string; match: Matcher | null }>();

/** Called when detectors change. Other processes see it within half a minute. */
export function forgetDetectors(): void {
  cache.clear();
}

async function sourcesOf(projectId: string) {
  const hit = cache.get(projectId);
  if (hit && hit.until > Date.now()) return hit;
  const rows = await db
    .selectFrom('projects as p')
    .leftJoin('detectors as d', (join) =>
      join
        .onRef('d.organization_id', '=', 'p.organization_id')
        .on('d.type', '=', 'impossible_travel')
        .on('d.state', 'in', ['test', 'production'])
        .on((eb) => eb.or([eb('d.project_id', 'is', null), eb('d.project_id', '=', eb.ref('p.id'))])),
    )
    .select(['p.organization_id', 'd.config'])
    .where('p.id', '=', projectId)
    .execute();
  const queries = rows.flatMap((row) => {
    const config = travelConfigSchema.safeParse(row.config);
    return config.success ? config.data.signIns.map((s) => s.query) : [];
  });
  const entry = {
    until: Date.now() + CACHE_MS,
    organizationId: rows[0]?.organization_id ?? '',
    match: queries.length > 0 ? createLogMatcher(queries) : null,
  };
  if (cache.size >= MAX_CACHED) cache.clear();
  cache.set(projectId, entry);
  return entry;
}

/** `logs` is only called for a project some detector watches. */
export async function queueSignIns(projectId: string, logs: () => SignInLog[]): Promise<void> {
  const { organizationId, match } = await sourcesOf(projectId);
  if (!match) return;
  const stored = logs().filter((log) => log.id);
  const hits = await match(stored);
  const matching = stored.filter((_, i) => hits[i] >= 0);
  if (matching.length === 0) return;
  const batch: SignInBatch = { organizationId, projectId, logs: matching };
  await createQueue<SignInBatch>(SIGN_IN_QUEUE).add('detect-signins', batch);
}
