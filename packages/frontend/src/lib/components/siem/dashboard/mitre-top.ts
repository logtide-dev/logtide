export interface MitreCountCell {
	tactic: string;
	technique: string;
	count: number;
}

/**
 * The `limit` techniques with the most detections (summed across tactics),
 * most frequent first. Ties are broken by technique id so the order is stable.
 */
export function topTechniquesByCount(cells: MitreCountCell[], limit = 10): string[] {
	const totals = new Map<string, number>();
	for (const c of cells) {
		totals.set(c.technique, (totals.get(c.technique) ?? 0) + c.count);
	}
	return [...totals.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, limit)
		.map(([technique]) => technique);
}
