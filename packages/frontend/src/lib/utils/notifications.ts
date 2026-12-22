import { goto } from '$app/navigation';
import { organizationStore } from '$lib/stores/organization';
import type { Notification } from '$lib/api/notifications';
import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
import Bell from '@lucide/svelte/icons/bell';
import Building2 from '@lucide/svelte/icons/building-2';
import FolderKanban from '@lucide/svelte/icons/folder-kanban';

export const NOTIFICATION_TYPE_LABELS: Record<Notification['type'], string> = {
  alert: 'Alerts',
  monitoring: 'Monitoring',
  project_health: 'Project health',
  hardware: 'Hardware',
  organization_invite: 'Invitations',
  project_update: 'Project updates',
  system: 'System',
};

export function notificationIcon(type: string) {
  if (type === 'alert') return AlertTriangle;
  if (type === 'organization_invite') return Building2;
  if (type === 'project_update') return FolderKanban;
  return Bell;
}

/** Go to what a notification is about, switching to its organization first. */
export function openNotification(notification: Notification, currentOrganizationId: string | undefined): void {
  if (notification.organizationId && notification.organizationId !== currentOrganizationId) {
    organizationStore.setCurrentOrganization(notification.organizationId);
  }
  if (notification.metadata?.link) void goto(notification.metadata.link);
  else if (notification.type === 'alert') void goto('/dashboard/alerts');
}
