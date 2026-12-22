/**
 * How many live streams one reader may keep open, WebSocket and SSE counted
 * together: what waits for a slow client is bounded per connection, and this
 * bounds it per person. Counted in each process.
 */
import { settingsService } from '../settings/service.js';

export const MAX_STREAMS_PER_READER = 20;
export const TOO_MANY_STREAMS = 'Too many live streams are open. Close one and try again.';

const open = new Map<string, number>();

/**
 * A place for one more stream of this reader, or null when all are taken. The
 * returned function gives it back and may be called more than once. Without
 * accounts everybody is the same reader, so nothing is counted.
 */
export async function takeStreamSlot(reader: string): Promise<(() => void) | null> {
  if ((await settingsService.getAuthMode()) === 'none') return () => {};
  const taken = open.get(reader) ?? 0;
  if (taken >= MAX_STREAMS_PER_READER) return null;
  open.set(reader, taken + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = open.get(reader)! - 1;
    if (left > 0) open.set(reader, left);
    else open.delete(reader);
  };
}
