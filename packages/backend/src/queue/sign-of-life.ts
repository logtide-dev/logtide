import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Read by the health check of the worker in the compose files. */
export const ALIVE_FILE = path.join(tmpdir(), 'logtide-worker-alive');

/**
 * Touches a file for as long as jobs can be worked on, whether there are any or not. The first time always: from then
 * on an old file means a worker that does not work, and no file one that cannot tell (an older version, a read only disk).
 */
export function startSignOfLife(works: () => Promise<boolean>, file = ALIVE_FILE, everyMs = 10_000): NodeJS.Timeout {
  const touch = () => writeFile(file, new Date().toISOString()).catch(() => {});
  let asking = false;
  void touch();
  return setInterval(async () => {
    if (asking) return; // the last question has no answer yet
    asking = true;
    try {
      if (await works()) await touch();
    } catch {
      // no answer is the answer
    } finally {
      asking = false;
    }
  }, everyMs);
}
