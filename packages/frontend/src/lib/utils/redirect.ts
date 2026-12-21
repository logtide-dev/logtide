/**
 * Guard against open-redirect via a user-supplied `redirect` query parameter.
 *
 * A value is only safe to navigate to if it is anchored at the site root and
 * cannot be coerced into a cross-origin destination. We require it to start with
 * a single "/" and reject protocol-relative forms ("//evil.com") including the
 * backslash variant ("/\\evil.com") that some browsers normalize to "//".
 */
export function isSafeInternalPath(path: string | null | undefined): path is string {
  if (!path) return false;
  if (path[0] !== '/') return false; // must be relative to the site root
  // Block "//evil.com" and "/\evil.com" (protocol-relative / browser-normalized).
  if (path[1] === '/' || path[1] === '\\') return false;
  // URL parsing drops tabs and newlines ("/\t/evil.com" becomes "//evil.com"):
  // no control characters at all, and the parsed result must stay same-origin.
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  try {
    const base = 'http://logtide.invalid';
    if (new URL(path, base).origin !== base) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * Return `path` if it is a safe in-app destination, otherwise `fallback`.
 */
export function safeRedirect(
  path: string | null | undefined,
  fallback = '/dashboard',
): string {
  return isSafeInternalPath(path) ? path : fallback;
}

const POST_AUTH_REDIRECT_KEY = 'logtide.postAuthRedirect';

/**
 * Keep the in-app destination (e.g. an invitation) across an external sign-in
 * (OIDC, SSO): the browser leaves the app and comes back on /auth/callback,
 * which has no query parameter of ours. Session storage stays in the tab.
 * Anything not a safe internal path clears it instead.
 */
export function rememberPostAuthRedirect(path: string | null | undefined): void {
  try {
    if (isSafeInternalPath(path)) sessionStorage.setItem(POST_AUTH_REDIRECT_KEY, path);
    else sessionStorage.removeItem(POST_AUTH_REDIRECT_KEY);
  } catch {
    // Storage unavailable: the user lands on the default page.
  }
}

/**
 * Read and forget the destination saved by rememberPostAuthRedirect. Checked
 * again on the way out, so a value planted in storage cannot leave the app.
 */
export function takePostAuthRedirect(): string | null {
  try {
    const path = sessionStorage.getItem(POST_AUTH_REDIRECT_KEY);
    sessionStorage.removeItem(POST_AUTH_REDIRECT_KEY);
    return isSafeInternalPath(path) ? path : null;
  } catch {
    return null;
  }
}
