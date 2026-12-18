import type { AlertRule } from '$lib/api/alerts';
import { toastStore } from '$lib/stores/toast';

/** The toast of a span alert created from the traces pages, with a link to the rule in the alerts list. */
export function announceSpanAlertCreated(rule: Pick<AlertRule, 'id'>, navigate: (href: string) => void): void {
  toastStore.successWithAction('Span alert created', {
    label: 'View alert',
    onClick: () => navigate(`/dashboard/alerts?rule=${encodeURIComponent(rule.id)}`),
  });
}
