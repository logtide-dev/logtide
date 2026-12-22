import { untrack } from 'svelte';
import type { DetectionEvent, DetectionGroup } from '@logtide/shared';
import { detectionsAPI } from '$lib/api/detections';
import { getIncident } from '$lib/api/siem';
import { groupKey, rowEnd } from './detections-model';

export const LOGS_PER_PAGE = 20;

interface Input {
  /** Null while there is nothing to show. */
  group: DetectionGroup | null;
  organizationId: string;
  test: boolean;
}

/** What the side panel and the page of a detection read about it. Call it while a component starts. */
export function createDetectionView(input: () => Input) {
  let detections = $state.raw<DetectionEvent[]>([]);
  let total = $state(0);
  let page = $state(1);
  let loading = $state(false);
  let error = $state('');
  const incidentTitles = $state<Record<string, string>>({});
  let seq = 0;
  let row = '';

  async function load(at: number) {
    const { group, organizationId, test } = input();
    if (!group) return;
    const mine = ++seq;
    page = at;
    loading = true;
    error = '';
    try {
      const result = await detectionsAPI.list({
        organizationId,
        like: group.latestDetectionId,
        test,
        from: group.from,
        to: rowEnd(group),
        limit: LOGS_PER_PAGE,
        offset: (at - 1) * LOGS_PER_PAGE,
      });
      if (mine !== seq) return;
      detections = result.detections;
      total = result.total;
    } catch (e) {
      if (mine === seq) error = e instanceof Error ? e.message : 'Could not load the detections';
    } finally {
      if (mine === seq) loading = false;
    }
  }

  // A list read again gives the same row as a new object: that is no reason to load.
  const loadKey = $derived.by(() => {
    const { group } = input();
    return group ? `${group.latestDetectionId} ${group.from} ${group.to}` : null;
  });
  $effect(() => {
    if (!loadKey) return;
    untrack(() => {
      const next = groupKey(input().group!);
      // More of the same row: what is shown stays until the answer.
      if (next !== row) {
        row = next;
        detections = [];
        total = 0;
      }
      void load(1);
    });
  });

  // Asked once per incident; without an answer the link stays as it is.
  $effect(() => {
    const { group, organizationId } = input();
    const id = group?.incidentId;
    if (!id || untrack(() => incidentTitles[id])) return;
    (async () => (await getIncident(id, organizationId)).incident.title)()
      .then((title) => (incidentTitles[id] = title))
      .catch(() => {});
  });

  return {
    get detections() {
      return detections;
    },
    get newest() {
      return detections[0] ?? null;
    },
    get total() {
      return total;
    },
    get page() {
      return page;
    },
    get loading() {
      return loading;
    },
    get error() {
      return error;
    },
    incidentTitle: (id: string): string | undefined => incidentTitles[id],
    load,
  };
}

export type DetectionView = ReturnType<typeof createDetectionView>;
