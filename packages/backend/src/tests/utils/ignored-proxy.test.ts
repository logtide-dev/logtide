import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasIgnoredProxy, noteIgnoredForwardedFor, resetIgnoredProxy } from '../../utils/ignored-proxy.js';

describe('ignored reverse proxy', () => {
  beforeEach(resetIgnoredProxy);
  afterEach(() => vi.restoreAllMocks());

  const from = (peer: string, clients: number) => {
    for (let i = 0; i < clients; i++) noteIgnoredForwardedFor(peer, `203.0.113.${i}, 10.0.0.1`);
  };

  it('tells once when several clients arrive through one private address', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    from('172.18.0.1', 4);
    expect(hasIgnoredProxy()).toBe(false);
    from('::ffff:172.18.0.1', 1);
    from('172.18.0.1', 20);
    expect(hasIgnoredProxy()).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('says nothing for one client, no header or a public address', () => {
    for (let i = 0; i < 20; i++) {
      noteIgnoredForwardedFor('10.0.0.2', '203.0.113.7');
      noteIgnoredForwardedFor('10.0.0.2', undefined);
    }
    from('198.51.100.4', 20);
    expect(hasIgnoredProxy()).toBe(false);
  });
});
