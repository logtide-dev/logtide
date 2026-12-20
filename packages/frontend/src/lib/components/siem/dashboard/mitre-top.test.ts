import { describe, it, expect } from 'vitest';
import { topTechniquesByCount } from './mitre-top';

describe('topTechniquesByCount', () => {
	it('picks the most frequent techniques, not the alphabetical first ones', () => {
		const cells = [
			...Array.from({ length: 12 }, (_, i) => ({
				tactic: 'execution',
				technique: `T10${String(i).padStart(2, '0')}`,
				count: 1,
			})),
			{ tactic: 'execution', technique: 'T9999', count: 500 },
		];
		const top = topTechniquesByCount(cells, 10);
		expect(top).toHaveLength(10);
		expect(top[0]).toBe('T9999');
	});

	it('sums a technique across tactics', () => {
		const cells = [
			{ tactic: 'a', technique: 'T1', count: 3 },
			{ tactic: 'b', technique: 'T1', count: 3 },
			{ tactic: 'a', technique: 'T2', count: 5 },
		];
		expect(topTechniquesByCount(cells, 1)).toEqual(['T1']);
	});

	it('breaks ties by technique id', () => {
		const cells = [
			{ tactic: 'a', technique: 'T2', count: 1 },
			{ tactic: 'a', technique: 'T1', count: 1 },
		];
		expect(topTechniquesByCount(cells, 2)).toEqual(['T1', 'T2']);
	});
});
