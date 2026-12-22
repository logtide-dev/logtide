import { EXCEPTION_DAYS } from '@logtide/shared';

/** Days from now, `date` for a chosen moment, or `never`. */
export type ExpiryChoice = '7' | '30' | '90' | 'date' | 'never';

export const DEFAULT_EXPIRY = String(EXCEPTION_DAYS) as ExpiryChoice;

export const EXPIRY_OPTIONS: { value: ExpiryChoice; label: string }[] = [
  { value: '7', label: 'In 7 days' },
  { value: '30', label: 'In 30 days' },
  { value: '90', label: 'In 90 days' },
  { value: 'date', label: 'On a date' },
  { value: 'never', label: 'Never' },
];

/** What the server takes: null for never. `date` is the local time of a datetime-local field. */
export function expiresAtOf(choice: ExpiryChoice, date: string): string | null {
  if (choice === 'never') return null;
  if (choice === 'date') return new Date(date).toISOString();
  return new Date(Date.now() + Number(choice) * 86_400_000).toISOString();
}

export function expiryIsValid(choice: ExpiryChoice, date: string): boolean {
  return choice !== 'date' || new Date(date).getTime() > Date.now();
}
