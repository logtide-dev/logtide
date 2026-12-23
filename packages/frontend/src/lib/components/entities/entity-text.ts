/** What people read about risk scores. A score is a sum of signals, never a verdict on somebody. */
import type { EntityType } from '$lib/api/risk';

export const TYPE_LABELS: Record<EntityType, string> = { ip: 'IP address', host: 'Host', user: 'User' };

export const n = (value: number) => value.toLocaleString('en-US');

/** `period` false: the column or the sentence around it names the 24 hours. */
export function changeText(score: number, previous: number, period = true): string {
  const change = score - previous;
  const text = change === 0 ? 'No change' : `${change > 0 ? 'Up' : 'Down'} ${n(Math.abs(change))}`;
  return period ? `${text} in 24 hours` : text;
}

export const pointsText = (score: number) => `${n(score)} ${score === 1 ? 'point' : 'points'}`;

export const tacticName = (tactic: string) =>
  tactic.replace(/[_-]/g, ' ').replace(/^\p{L}/u, (letter) => letter.toUpperCase());

export function entityHref(e: { type: EntityType; value: string; projectId: string | null }): string {
  const params = new URLSearchParams({ type: e.type, value: e.value });
  if (e.projectId) params.set('projectId', e.projectId);
  return `/dashboard/security/entities/detail?${params}`;
}
