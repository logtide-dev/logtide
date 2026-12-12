import { get } from 'svelte/store';
import { currentOrganization } from '$lib/stores/organization';

/** True when the signed-in user is an owner or admin of the current organization. */
export function viewerCanManageOrg(): boolean {
  const role = get(currentOrganization)?.role;
  return role === 'owner' || role === 'admin';
}
