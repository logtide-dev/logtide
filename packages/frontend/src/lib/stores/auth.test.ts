import { describe, it, expect, vi, beforeEach } from 'vitest';

const { reset } = vi.hoisted(() => ({ reset: vi.fn() }));
vi.mock('./capabilities', () => ({ capabilitiesStore: { reset } }));

import { authStore } from './auth';

describe('authStore capabilities reset', () => {
  beforeEach(() => reset.mockReset());

  it('resets capabilities on sign-in', () => {
    authStore.setAuth({ id: 'u', email: 'a@b.c', name: 'A' }, 't');
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('resets capabilities on logout', () => {
    authStore.clearAuth();
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
