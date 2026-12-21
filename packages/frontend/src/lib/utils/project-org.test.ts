import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

const reset = vi.fn();
vi.mock('$lib/stores/org-projects', () => ({
  orgProjectsStore: { reset: (...a: unknown[]) => reset(...a), load: vi.fn(), projectName: vi.fn(), subscribe: vi.fn() },
}));
vi.mock('$lib/components/shell/palette/registry', () => ({ clearPaletteCache: vi.fn() }));
vi.mock('$lib/components/shell/org-switch', () => ({
  resetOrgScopedState: () => reset(),
}));

import { alignOrganizationToProject } from './project-org';
import { organizationStore } from '$lib/stores/organization';
import { scopeStore } from '$lib/stores/scope';

const org = (id: string) => ({ id, name: id, slug: id, role: 'owner' }) as never;

describe('alignOrganizationToProject', () => {
  beforeEach(() => {
    reset.mockReset();
    scopeStore.reset();
    organizationStore.setOrganizations([org('org-a'), org('org-b')]);
    organizationStore.setCurrentOrganization(org('org-a'));
  });

  it('switches to the organization of the project and scopes to it', async () => {
    const changed = await alignOrganizationToProject('p-b', () => 't', {
      getProjectOrganizationId: async () => 'org-b',
    });
    expect(changed).toBe(true);
    expect(get(organizationStore).currentOrganization?.id).toBe('org-b');
    expect(get(scopeStore).projectIds).toEqual(['p-b']);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the project is in the active organization', async () => {
    const changed = await alignOrganizationToProject('p-a', () => 't', {
      getProjectOrganizationId: async () => 'org-a',
    });
    expect(changed).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });

  it('does nothing for an unknown project or an organization the user is not in', async () => {
    expect(
      await alignOrganizationToProject('x', () => 't', { getProjectOrganizationId: async () => null })
    ).toBe(false);
    expect(
      await alignOrganizationToProject('x', () => 't', { getProjectOrganizationId: async () => 'org-z' })
    ).toBe(false);
    expect(get(organizationStore).currentOrganization?.id).toBe('org-a');
  });
});
