import { describe, it, expect } from 'vitest';
import { load } from './patterns/+page';

describe('old identifiers address', () => {
  it('redirects to identifiers and keeps the query string', () => {
    try {
      (load as (e: { url: URL }) => unknown)({ url: new URL('http://x/dashboard/settings/patterns?a=1') });
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ status: 308, location: '/dashboard/settings/identifiers?a=1' });
    }
  });
});
