import type { TotalAccuracy } from '$lib/api/logs';

/** What goes before a total that is not exact. */
export function totalPrefix(accuracy: TotalAccuracy | null): string {
	return accuracy === 'lowerBound' ? 'at least ' : accuracy === 'estimate' ? 'about ' : '';
}

/** Why a total is not exact, for its tooltip. */
export function totalExplanation(accuracy: TotalAccuracy): string {
	return accuracy === 'lowerBound'
		? 'Counting stopped at the time limit, there may be more.'
		: 'Estimated by the database, not counted.';
}
