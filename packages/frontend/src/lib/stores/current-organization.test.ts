import { describe, it, expect, vi } from 'vitest';
import { currentOrganization, organizationStore } from './organization';

const org = (id: string, over = {}) => ({ id, name: `Org ${id}`, slug: id, role: 'owner', ...over }) as never;

describe('currentOrganization', () => {
  it('tells its subscribers about real changes only', async () => {
    const seen = vi.fn();
    const stop = currentOrganization.subscribe(seen);
    await organizationStore.fetchOrganizations(async () => [org('a'), org('b')]);
    const first = seen.mock.calls.length;
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }));
    // The same list again, as at every page load: new objects, same content.
    await organizationStore.fetchOrganizations(async () => [org('a'), org('b')]);
    expect(seen).toHaveBeenCalledTimes(first);
    await organizationStore.fetchOrganizations(async () => [org('a', { name: 'Renamed' }), org('b')]);
    expect(seen).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'Renamed' }));
    stop();
    const late = vi.fn();
    currentOrganization.subscribe(late)();
    expect(late).toHaveBeenCalledWith(expect.objectContaining({ name: 'Renamed' }));
  });
});
