import { AuthError, AuthErrorCode } from './providers/types.js';

const WRONG = new Set<AuthErrorCode>([
  AuthErrorCode.INVALID_CREDENTIALS,
  AuthErrorCode.SSO_REQUIRED,
  AuthErrorCode.USER_DISABLED,
]);

/** A sign-in refused for what was typed, not because something is down. */
export const isWrongSignIn = (error: unknown): boolean => error instanceof AuthError && WRONG.has(error.code);
