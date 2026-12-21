import { get } from 'svelte/store';
import type { OrganizationWithRole } from '@logtide/shared';
import { organizationStore } from '$lib/stores/organization';
import { scopeStore } from '$lib/stores/scope';
import { ProjectsAPI } from '$lib/api/projects';
import { resetOrgScopedState } from '$lib/components/shell/org-switch';

export interface ProjectOrgDeps {
  getProjectOrganizationId: (projectId: string) => Promise<string | null>;
}

/**
 * A deep link carries a `project` of an organization the user belongs to, but
 * the header shows the last selected one. Make the project's organization the
 * active one (without navigating: the page stays on the link) and the project
 * the scope. Returns true when the organization was switched. Unknown or
 * inaccessible projects leave everything as is.
 */
export async function alignOrganizationToProject(
  projectId: string,
  getToken: () => string | null,
  deps?: ProjectOrgDeps
): Promise<boolean> {
  const state = get(organizationStore);
  const lookup =
    deps?.getProjectOrganizationId ??
    (async (id: string) => {
      try {
        return (await new ProjectsAPI(getToken).getProject(id)).project.organizationId ?? null;
      } catch {
        return null;
      }
    });
  const organizationId = await lookup(projectId);
  if (!organizationId || state.currentOrganization?.id === organizationId) return false;
  const org: OrganizationWithRole | undefined = get(organizationStore).organizations.find(
    (o) => o.id === organizationId
  );
  if (!org) return false;
  organizationStore.setCurrentOrganization(org);
  resetOrgScopedState();
  scopeStore.setProjects([projectId]);
  return true;
}
