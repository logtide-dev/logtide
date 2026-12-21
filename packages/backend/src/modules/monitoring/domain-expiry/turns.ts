/** Which waiting domain monitors to check first. */
export interface Waiting {
  organization_id: string;
  interval_seconds: number;
  last_checked_at: Date | null;
  updated_at: Date;
}

/** Since when a monitor has been waiting: a new or edited one only since it was saved. */
function dueSince(m: Waiting): number {
  return m.last_checked_at ? m.last_checked_at.getTime() + m.interval_seconds * 1000 : m.updated_at.getTime();
}

/**
 * One monitor per organization in turn, longest waiting first, so one
 * organization with many domains does not delay everybody else.
 */
export function takeTurns<T extends Waiting>(monitors: T[], limit: number): T[] {
  const queues = new Map<string, T[]>();
  for (const m of [...monitors].sort((a, b) => dueSince(a) - dueSince(b))) {
    const queue = queues.get(m.organization_id);
    if (queue) queue.push(m);
    else queues.set(m.organization_id, [m]);
  }
  const taken: T[] = [];
  for (let turn = 0; taken.length < Math.min(limit, monitors.length); turn++) {
    for (const queue of queues.values()) {
      if (turn < queue.length && taken.length < limit) taken.push(queue[turn]);
    }
  }
  return taken;
}
