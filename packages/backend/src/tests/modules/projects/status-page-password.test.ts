import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../database/connection.js', () => ({ db: {} }));

import {
  statusPagePasswordProblem,
  STATUS_PAGE_PASSWORD_MIN_LENGTH,
} from '../../../modules/projects/service.js';

describe('statusPagePasswordProblem', () => {
  it('rejects password visibility without a password when none is stored', () => {
    expect(
      statusPagePasswordProblem({ effectiveVisibility: 'password', newPassword: undefined, passwordAlreadySet: false }),
    ).toMatch(/password is required/i);
  });

  it('accepts password visibility when a password is already stored', () => {
    expect(
      statusPagePasswordProblem({ effectiveVisibility: 'password', newPassword: undefined, passwordAlreadySet: true }),
    ).toBeNull();
  });

  it('accepts a new password of the minimum length and rejects a shorter one', () => {
    const ok = 'x'.repeat(STATUS_PAGE_PASSWORD_MIN_LENGTH);
    expect(statusPagePasswordProblem({ effectiveVisibility: 'password', newPassword: ok, passwordAlreadySet: false })).toBeNull();
    expect(
      statusPagePasswordProblem({ effectiveVisibility: 'password', newPassword: ok.slice(1), passwordAlreadySet: false }),
    ).toMatch(/at least 8/);
  });

  it('does not care about the password for other visibilities', () => {
    for (const v of ['disabled', 'public', 'members_only'] as const) {
      expect(statusPagePasswordProblem({ effectiveVisibility: v, newPassword: undefined, passwordAlreadySet: false })).toBeNull();
    }
  });
});
