import { describe, expect, it } from 'vitest';

import { makeHistogram } from '../src/metrics/series.js';
import { samplesOf } from './helpers/metrics.js';

// What Prometheus computes quantiles from: each bucket holds the observations at most equal to its
// bound, those of the buckets below included
describe('the buckets of a histogram', () => {
	const bucketsAfter = (...values: number[]): [string | undefined, number][] => {
		const histogram = makeHistogram('h', [1, 5, 10]);
		for (const value of values) histogram.observe({ kind: 'k' }, value);
		return samplesOf(histogram.lines().join('\n'))
			.filter((s) => s.name === 'h_bucket')
			.map((s) => [s.labels['le'], s.value]);
	};

	it('are cumulative', () => {
		expect(bucketsAfter(0.5, 3, 4, 7, 20)).toEqual([
			['1', 1],
			['5', 3],
			['10', 4],
			['+Inf', 5]
		]);
	});

	it('hold a value equal to their bound', () => {
		expect(bucketsAfter(1, 5, 10)).toEqual([
			['1', 1],
			['5', 2],
			['10', 3],
			['+Inf', 3]
		]);
	});
});
