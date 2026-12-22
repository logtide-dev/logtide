import { DETECTION_RETENTION_DAYS, type DetectionGroup } from '@logtide/shared';
import { detectionsAPI, DetectionApiError } from '$lib/api/detections';
import { groupOf } from './detections-model';

const DAY_MS = 86_400_000;

/**
 * The row a detection belongs to, counted since `from`. Null when the organization
 * has no such detection, or the address is not one.
 */
export async function findRow(organizationId: string, id: string, test: boolean, from?: string): Promise<DetectionGroup | null> {
  const query = {
    organizationId,
    like: id,
    test,
    from: from ?? new Date(Date.now() - DETECTION_RETENTION_DAYS * DAY_MS).toISOString(),
    limit: 1,
  };
  try {
    const newest = await detectionsAPI.list({ ...query, offset: 0 });
    const [last] = newest.detections;
    if (!last) return null;
    const oldest = newest.total > 1 ? await detectionsAPI.list({ ...query, offset: newest.total - 1 }) : newest;
    return groupOf(last, oldest.detections[0] ?? last, newest.total);
  } catch (e) {
    if (e instanceof DetectionApiError && e.status === 400) return null;
    throw e;
  }
}

/** The same when nobody says whether a rule in test made it: those are listed apart. */
export async function findAnyRow(organizationId: string, id: string): Promise<{ group: DetectionGroup; test: boolean } | null> {
  for (const test of [false, true]) {
    const group = await findRow(organizationId, id, test);
    if (group) return { group, test };
  }
  return null;
}
