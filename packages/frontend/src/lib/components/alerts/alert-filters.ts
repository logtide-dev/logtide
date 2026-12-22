import type { AlertRule } from '$lib/api/alerts';
import { deriveRuleState } from './alert-model';

export interface AlertFilterValue {
	q: string;
	/** '' for any. */
	state: string;
	type: string;
}

export const STATE_OPTIONS = [
	{ value: '', label: 'Any state' },
	{ value: 'firing', label: 'Firing' },
	{ value: 'ok', label: 'OK' },
	{ value: 'snoozed', label: 'Snoozed' },
	{ value: 'disabled', label: 'Disabled' },
];

export const TYPE_OPTIONS = [
	{ value: '', label: 'Any type' },
	{ value: 'threshold', label: 'Log threshold' },
	{ value: 'rate_of_change', label: 'Anomaly' },
	{ value: 'metric', label: 'Metric' },
	{ value: 'span', label: 'Span' },
];

export function matchesText(q: string, ...values: Array<string | null | undefined>): boolean {
	const needle = q.trim().toLowerCase();
	return !needle || values.some((v) => v?.toLowerCase().includes(needle));
}

export function filterRules(rules: AlertRule[], value: AlertFilterValue): AlertRule[] {
	return rules.filter(
		(r) =>
			matchesText(value.q, r.name, r.service) &&
			(!value.state || deriveRuleState(r) === value.state) &&
			(!value.type || (r.alertType ?? 'threshold') === value.type),
	);
}
