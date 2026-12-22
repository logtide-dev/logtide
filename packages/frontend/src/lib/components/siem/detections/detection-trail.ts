import type { DetectionGroup } from '@logtide/shared';

/** The list a detection was opened from, so that its page can go on to the next one. */
export interface DetectionTrail {
  organizationId: string;
  rows: DetectionGroup[];
  test: boolean;
  /** The address of the list. */
  back: string;
}

const KEY = 'logtide:detection-trail';

export function rememberTrail(trail: DetectionTrail): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify(trail));
  } catch {
    // Without storage the page opens all the same, with no previous and next.
  }
}

/** The list and the place in it, for a detection that was opened from one in this tab. */
export function readTrail(organizationId: string, id: string): (DetectionTrail & { index: number }) | null {
  try {
    const trail = JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as DetectionTrail | null;
    if (!trail || trail.organizationId !== organizationId || !Array.isArray(trail.rows)) return null;
    const index = trail.rows.findIndex((r) => r.latestDetectionId === id);
    return index < 0 ? null : { ...trail, index };
  } catch {
    return null;
  }
}
