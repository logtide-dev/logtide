import type { NotificationRoutingPreview } from '$lib/api/notification-routing';

/** Who gets the notices of a rule, for a sentence that starts with it. Null while it is asked for. */
export function whoIsTold(preview: NotificationRoutingPreview | null, failed: boolean): string {
  if (failed) return 'Could not load who is told';
  if (!preview) return 'Checking who is told';
  const names = preview.destinations.map((d) => `${d.name} (${d.type})`).join(', ');
  if (!preview.fallback) return names || 'Nobody';
  return names ? `${names}, and owners and admins by email` : 'Owners and admins by email';
}
