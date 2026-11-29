import { AuthError, AuthErrorCode } from '../modules/auth/providers/types.js';
import type { LoginFlow, LoginGuard, LoginGuardResult } from './types.js';

/** A guard that has not answered by then counts as `{ allow: true }`. */
export const LOGIN_GUARD_TIMEOUT_MS = 3000;

export const LOGIN_DENIED_MESSAGE = 'Sign in with single sign-on to continue';

/**
 * Thrown by assertLoginAllowed. An AuthError with code SSO_REQUIRED, but a
 * distinct class so routes answer it with `code: 'sso_required'` while the
 * existing SSO_REQUIRED answer (user without password) stays unchanged.
 */
export class LoginDeniedError extends AuthError {
  // Type-only narrowing (no runtime field): keeps LoginDeniedError and
  // AuthError structurally distinct so `isLoginDenied` narrows correctly.
  declare readonly code: AuthErrorCode.SSO_REQUIRED;

  constructor(redirectUrl?: string) {
    super(LOGIN_DENIED_MESSAGE, AuthErrorCode.SSO_REQUIRED, redirectUrl);
    this.name = 'LoginDeniedError';
  }
}

export function isLoginDenied(err: unknown): err is LoginDeniedError {
  return err instanceof LoginDeniedError;
}

/** HTTP body for a guard denial: `{ error, code: 'sso_required', redirectUrl? }`. */
export function loginDeniedBody(err: LoginDeniedError): {
  error: string;
  code: 'sso_required';
  redirectUrl?: string;
} {
  return {
    error: LOGIN_DENIED_MESSAGE,
    code: 'sso_required',
    ...(err.redirectUrl ? { redirectUrl: err.redirectUrl } : {}),
  };
}

const ALLOW: LoginGuardResult = { allow: true };
const TIMED_OUT = Symbol('timed out');

/** In registration order. Module state, like the hook registry. */
const guards: Array<{ extension: string; guard: LoginGuard }> = [];

export function registerLoginGuard(extension: string, guard: LoginGuard): void {
  if (typeof guard !== 'function') {
    throw new TypeError(`[Extensions] Extension '${extension}' passed a non-function to auth.onLogin()`);
  }
  if (guards.some((g) => g.extension === extension)) {
    throw new Error(`[Extensions] Extension '${extension}' called auth.onLogin() more than once`);
  }
  guards.push({ extension, guard });
}

/** True when at least one extension registered a guard. */
export function hasLoginGuards(): boolean {
  return guards.length > 0;
}

/** Tests only (and initExtensions, which starts from a clean registry). */
export function resetLoginGuards(): void {
  guards.length = 0;
}

function safeRedirectUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function normalizeResult(extension: string, value: unknown): LoginGuardResult {
  if (value && typeof value === 'object') {
    const v = value as { allow?: unknown; redirectUrl?: unknown };
    if (v.allow === true) return ALLOW;
    if (v.allow === false) {
      const redirectUrl = safeRedirectUrl(v.redirectUrl);
      if (v.redirectUrl !== undefined && !redirectUrl) {
        console.error(`[ext:${extension}] login guard redirectUrl dropped (not an absolute http(s) URL)`);
      }
      return redirectUrl ? { allow: false, redirectUrl } : { allow: false };
    }
  }
  console.error(`[ext:${extension}] login guard returned an invalid result, allowing:`, value);
  return ALLOW;
}

async function callGuard(
  extension: string,
  guard: LoginGuard,
  input: { email: string; flow: LoginFlow }
): Promise<LoginGuardResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), LOGIN_GUARD_TIMEOUT_MS);
    });
    // The .then() turns a synchronous throw into a rejection.
    const answer = await Promise.race([
      Promise.resolve().then(() => guard({ email: input.email, flow: input.flow })),
      timeout,
    ]);
    if (answer === TIMED_OUT) {
      console.error(`[ext:${extension}] login guard did not answer within ${LOGIN_GUARD_TIMEOUT_MS} ms, allowing`);
      return ALLOW;
    }
    return normalizeResult(extension, answer);
  } catch (err) {
    console.error(`[ext:${extension}] login guard threw, allowing:`, err);
    return ALLOW;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask every registered guard, in registration order; the first denial wins.
 * Never throws: a failing guard counts as allow.
 */
export async function runLoginGuards(input: { email: string; flow: LoginFlow }): Promise<LoginGuardResult> {
  if (guards.length === 0) return ALLOW;
  const email = String(input.email ?? '').trim().toLowerCase();
  // Snapshot: a reset while a login is in flight does not skip guards mid-loop.
  for (const { extension, guard } of [...guards]) {
    const result = await callGuard(extension, guard, { email, flow: input.flow });
    if (!result.allow) return result;
  }
  return ALLOW;
}

/** Throws LoginDeniedError (AuthError SSO_REQUIRED) when a guard denies the email. */
export async function assertLoginAllowed(email: string, flow: LoginFlow): Promise<void> {
  const result = await runLoginGuards({ email, flow });
  if (!result.allow) throw new LoginDeniedError(result.redirectUrl);
}
