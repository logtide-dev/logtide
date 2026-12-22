import { goto } from '$app/navigation';
import { writable } from 'svelte/store';
import { organizationStore } from '$lib/stores/organization';
import type { Notification } from '$lib/api/notifications';
import { formatDateShort, formatDateTime } from '$lib/utils/datetime';
import { severityTone } from '$lib/utils/severity';
import Activity from '@lucide/svelte/icons/activity';
import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
import Bell from '@lucide/svelte/icons/bell';
import Building2 from '@lucide/svelte/icons/building-2';
import Cpu from '@lucide/svelte/icons/cpu';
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
  if (type === 'monitoring') return Activity;
  if (type === 'hardware') return Cpu;
  return Bell;
}

/** Colour of the icon: the severity when the notification has one; an alert without one is serious. */
export function notificationTone({ type, metadata }: Pick<Notification, 'type' | 'metadata'>): string {
  if (typeof metadata?.severity === 'string') return severityTone(metadata.severity).text;
  return type === 'alert' ? 'text-destructive-text' : 'text-muted-foreground';
}

/** The same title and project in a row, read or unread alike, become one group; the newest comes first. */
export function groupRepeats(items: Notification[]): Notification[][] {
  const groups: Notification[][] = [];
  for (const n of items) {
    const last = groups.at(-1)?.[0];
    const same =
      last &&
      last.title === n.title &&
      last.type === n.type &&
      last.projectId === n.projectId &&
      last.organizationId === n.organizationId &&
      last.read === n.read;
    if (same) groups.at(-1)!.push(n);
    else groups.push([n]);
  }
  return groups;
}

/** Notifications under the day they arrived, in the time zone of the viewer. */
export function groupByDay(items: Notification[], now: Date = new Date()): { day: string; label: string; items: Notification[] }[] {
  const dayOf = (value: Date | string) => formatDateTime(value).slice(0, 10);
  const today = dayOf(now);
  // A calendar step, not 24 hours: days are not all as long.
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const days: { day: string; label: string; items: Notification[] }[] = [];
  for (const n of items) {
    const day = dayOf(n.createdAt);
    if (days.at(-1)?.day !== day) {
      const label = day === today ? 'Today' : day === yesterday ? 'Yesterday' : formatDateShort(n.createdAt);
      days.push({ day, label, items: [] });
    }
    days.at(-1)!.items.push(n);
  }
  return days;
}

type Place = 'bell' | 'page';
const changed = writable<Place | null>(null);

/** Said by the bell or the page after a change of its own, so that the other one reloads. */
export function announceChange(by: Place): void {
  changed.set(by);
  changed.set(null);
}

/** Runs when the other place changed something. Returns the way to stop. */
export function onChangeBy(by: Place, run: () => void): () => void {
  return changed.subscribe((place) => {
    if (place === by) run();
  });
}

/** Go to what a notification is about, switching to its organization first. */
export function openNotification(notification: Notification, currentOrganizationId: string | undefined): void {
  if (notification.organizationId && notification.organizationId !== currentOrganizationId) {
    organizationStore.setCurrentOrganization(notification.organizationId);
  }
  if (notification.metadata?.link) void goto(notification.metadata.link);
  else if (notification.type === 'alert') void goto('/dashboard/alerts');
}
