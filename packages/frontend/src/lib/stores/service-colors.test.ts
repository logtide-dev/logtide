import { describe, it, expect, vi } from 'vitest';
import { get } from 'svelte/store';
import { mergeServiceOrder, createServiceColors } from './service-colors';
import { serviceColorToken } from '$lib/utils/trace-tree';

describe('mergeServiceOrder', () => {
  it('puts project services first, then unknown trace services in trace order', () => {
    expect(mergeServiceOrder(['a', 'b', 'c'], ['z', 'b', 'y'])).toEqual(['a', 'b', 'c', 'z', 'y']);
  });

  it('gives the same token to a service in two traces with different service sets', () => {
    const project = ['api', 'db', 'web'];
    const one = mergeServiceOrder(project, ['db', 'web']);
    const two = mergeServiceOrder(project, ['api', 'db']);
    expect(serviceColorToken('db', one)).toBe(serviceColorToken('db', two));
  });

  it('places a service missing from the project list after the known ones', () => {
    const order = mergeServiceOrder(['a', 'b'], ['new']);
    expect(order.indexOf('new')).toBeGreaterThan(order.indexOf('b'));
  });

  it('falls back to the trace order without a project list', () => {
    expect(mergeServiceOrder([], ['b', 'a'])).toEqual(['b', 'a']);
  });
});

describe('createServiceColors', () => {
  it('loads once for two concurrent ensure calls', async () => {
    const load = vi.fn().mockResolvedValue(['b', 'a']);
    const store = createServiceColors(load);
    await Promise.all([store.ensure('p1'), store.ensure('p1')]);
    await store.ensure('p1');
    expect(load).toHaveBeenCalledTimes(1);
    expect(get(store)).toEqual({ p1: ['a', 'b'] });
  });

  it('retries after a failed load', async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue(['a']);
    const store = createServiceColors(load);
    await store.ensure('p1');
    expect(get(store).p1).toBeUndefined();
    await store.ensure('p1');
    expect(load).toHaveBeenCalledTimes(2);
    expect(get(store).p1).toEqual(['a']);
  });

  it('keeps projects separate', async () => {
    const load = vi.fn(async (id: string) => (id === 'p1' ? ['a'] : ['x', 'y']));
    const store = createServiceColors(load);
    await store.ensure('p1');
    await store.ensure('p2');
    expect(get(store)).toEqual({ p1: ['a'], p2: ['x', 'y'] });
  });

  it('reset forgets everything so the next ensure loads again', async () => {
    const load = vi.fn().mockResolvedValue(['a']);
    const store = createServiceColors(load);
    await store.ensure('p1');
    store.reset();
    expect(get(store)).toEqual({});
    await store.ensure('p1');
    expect(load).toHaveBeenCalledTimes(2);
  });
});
