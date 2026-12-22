/** What people read about risk scores. A score is a sum of signals, never a verdict on somebody. */
import type { EntityType } from '$lib/api/risk';

export const TYPE_LABELS: Record<EntityType, string> = { ip: 'IP address', host: 'Host', user: 'User' };

export const n = (value: number) => value.toLocaleString('en-US');

export function changeText(score: number, previous: number): string {
  const change = score - previous;
  if (change === 0) return 'No change in 24 hours';
  return `${change > 0 ? 'Up' : 'Down'} ${n(Math.abs(change))} in 24 hours`;
}

const ordinal = (value: number) => {
  const tens = value % 100;
  const suffix = tens > 10 && tens < 14 ? 'th' : (['th', 'st', 'nd', 'rd'][value % 10] ?? 'th');
  return `${value}${suffix}`;
};

export function repeatText(repeat: number): string {
  if (repeat <= 1) return 'First from this rule in 7 days';
  return `${ordinal(repeat)} from this rule in 7 days, counts 1/${repeat}`;
}

export const tacticName = (tactic: string) =>
  tactic.replace(/_/g, ' ').replace(/^\p{L}/u, (letter) => letter.toUpperCase());

export function entityHref(e: { type: EntityType; value: string; projectId: string | null }): string {
  const params = new URLSearchParams({ type: e.type, value: e.value });
  if (e.projectId) params.set('projectId', e.projectId);
  return `/dashboard/security/entities/detail?${params}`;
}
