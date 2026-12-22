import type { DetectionEvent, DetectionGroup } from '@logtide/shared';
import type { MoreAction } from '$lib/components/app/more-actions';
import { logLink } from '$lib/components/siem/shared/log-link';

interface Input {
  group: DetectionGroup;
  /** Made by a rule in test: nothing of it can go into an incident. */
  test: boolean;
  /** Owners and admins add exceptions. */
  canManage: boolean;
  /** Null until the logs are read. */
  newest: DetectionEvent | null;
  onCreate: () => void;
  onAdd: () => void;
  onFalsePositive: () => void;
  onException: () => void;
}

/** Only Sigma rules have exceptions, and an incident offers its own when it is marked. */
export const canExcept = (g: DetectionGroup, canManage: boolean, test: boolean): boolean =>
  canManage && g.sourceKind === 'sigma' && (test || !g.incidentId);

/** What to do about a detection: the main thing, what else is usual, and the rest. */
export function detectionActions(i: Input): { main: MoreAction | null; next: MoreAction[]; rest: MoreAction[] } {
  const { group: g, test, newest } = i;
  const held = !test && !!g.incidentId;
  const next: MoreAction[] = [];
  if (held) next.push({ label: 'Mark as false positive', onSelect: i.onFalsePositive });
  if (canExcept(g, i.canManage, test)) {
    next.push({ label: 'False positive: add exception', disabled: !newest, onSelect: i.onException });
  }
  if (newest) {
    next.push({
      label: 'Logs around it',
      href: logLink({ logId: newest.logId, projectId: newest.projectId, time: newest.logTime ?? newest.time }),
    });
  }
  if (test) return { main: null, next, rest: [] };
  return {
    main: held
      ? { label: 'Open incident', href: `/dashboard/incidents/${g.incidentId}` }
      : { label: 'Create incident', onSelect: i.onCreate },
    next,
    rest: [
      ...(held ? [{ label: 'Create a new incident', onSelect: i.onCreate }] : []),
      { label: held ? 'Add to another incident' : 'Add to an open incident', onSelect: i.onAdd },
    ],
  };
}
