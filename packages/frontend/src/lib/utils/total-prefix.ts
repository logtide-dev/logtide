import type { TotalAccuracy } from '$lib/api/logs';

/** What goes before a total that is not exact. */
export function totalPrefix(accuracy: TotalAccuracy | null): string {
	return accuracy === 'lowerBound' ? 'at least ' : accuracy === 'estimate' ? 'about ' : '';
}
