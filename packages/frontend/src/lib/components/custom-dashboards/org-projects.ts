import { get } from 'svelte/store';
import { ProjectsAPI } from '$lib/api/projects';
import { authStore } from '$lib/stores/auth';

export interface ProjectOption {
  id: string;
  name: string;
}

/** Projects of the organization, for the project variable selector. */
export async function loadOrgProjects(organizationId: string): Promise<ProjectOption[]> {
  const token = get(authStore).token;
  if (!token) return [];
  const api = new ProjectsAPI(() => token);
  return (await api.getProjects(organizationId)).projects.map((p) => ({ id: p.id, name: p.name }));
}
