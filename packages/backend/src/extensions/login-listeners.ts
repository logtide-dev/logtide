import { context } from '@logtide/shared/context';
import type { LoginSucceededEvent, LoginSucceededListener } from './types.js';

/** In registration order. Module state, like the login guards. */
const listeners: Array<{ extension: string; listener: LoginSucceededListener }> = [];

export function registerLoginListener(extension: string, listener: LoginSucceededListener): void {
  if (typeof listener !== 'function') {
    throw new TypeError(
      `[Extensions] Extension '${extension}' passed a non-function to auth.onLoginSucceeded()`
    );
  }
  listeners.push({ extension, listener });
}

/** Tests only (and initExtensions, which starts from a clean registry). */
export function resetLoginListeners(): void {
  listeners.length = 0;
}

/**
 * Tell every listener a session was created. Returns at once: each listener
 * runs detached, so a slow or hanging one never delays the sign-in, and a
 * listener that throws or rejects is logged and ignored.
 */
export function emitLoginSucceeded(event: LoginSucceededEvent): void {
  if (listeners.length === 0) return;
  for (const { extension, listener } of [...listeners]) {
    // Fresh system context: the listener must not inherit the user, the
    // organization or the request id of the sign-in request that triggered it.
    void Promise.resolve()
      .then(() => context.runAsSystem(`ext:${extension}:login-succeeded`, () => listener({ ...event })))
      .catch((err) => {
        console.error(`[ext:${extension}] onLoginSucceeded listener failed:`, err);
      });
  }
}
