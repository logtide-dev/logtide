/**
 * Stops a server in the order that loses nothing: first no more requests, for
 * a bounded time, then what is buffered is written. A supervisor kills the
 * process after its own grace period (Docker: 10 seconds unless told
 * otherwise), so no step may wait for ever.
 */
export interface ShutdownStep {
  name: string;
  run: () => unknown;
  timeoutMs: number;
  /** Run when the step has not ended in time. */
  onTimeout?: () => unknown;
}

/** Steps of one group run together; a group starts when the one before has ended. */
export async function shutdownInOrder(groups: ShutdownStep[][]): Promise<void> {
  for (const group of groups) {
    await Promise.all(group.map(runStep));
  }
}

async function runStep({ name, run, timeoutMs, onTimeout }: ShutdownStep): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), timeoutMs)));
  try {
    const done = (async () => run())().then(() => 'done' as const);
    if ((await Promise.race([done, late])) === 'late') {
      console.error(`[Server] Shutdown step "${name}" did not end in ${timeoutMs} ms`);
      // Still waited on by nobody: its failure must not end the process.
      done.catch(() => {});
      await onTimeout?.();
    }
  } catch (error) {
    // The other steps still have to write what they hold.
    console.error(`[Server] Shutdown step "${name}" failed:`, error);
  } finally {
    clearTimeout(timer);
  }
}
