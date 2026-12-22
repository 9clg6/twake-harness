import { expect } from 'vitest';

export interface Sample {
	readonly name: string;
	readonly labels: Readonly<Record<string, string>>;
	readonly value: number;
}

// The samples of a Prometheus exposition, as a scraper reads them
export function samplesOf(text: string): Sample[] {
	return text.split('\n').flatMap((line) => {
		const sample = /^(\w+)(?:\{(.*)\})? (\S+)$/.exec(line);
		if (sample === null) return [];
		const pairs = [...(sample[2] ?? '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)];
		return [
			{
				name: sample[1] ?? '',
				labels: Object.fromEntries(pairs.map((pair) => [pair[1] ?? '', pair[2] ?? ''])),
				value: Number(sample[3])
			}
		];
	});
}

// What an operator's sum(name{selector}) reads over the instances of a role
export function total(
	texts: readonly string[],
	name: string,
	selector: Record<string, string>
): number {
	return texts
		.flatMap(samplesOf)
		.filter(
			(s) =>
				s.name === name && Object.entries(selector).every(([key, value]) => s.labels[key] === value)
		)
		.reduce((sum, s) => sum + s.value, 0);
}

export type Labels = Readonly<Record<string, string>>;

function matches(sample: Sample, name: string, selector: Labels): boolean {
	return (
		sample.name === name &&
		Object.entries(selector).every(([key, value]) => sample.labels[key] === value)
	);
}

const seriesKey = (labels: Labels): string =>
	JSON.stringify(
		Object.entries(labels)
			.filter(([key]) => key !== 'le')
			.sort()
	);

// What Prometheus asks of a histogram, which a quantile is computed from: buckets that only grow
// with their bound, a last one for +Inf that holds as many as _count, and a _sum. Resolves to the
// labels of the series of the metric that match
export function histogramSeries(text: string, name: string, selector: Labels = {}): Labels[] {
	expect(text.split('\n'), `TYPE of ${name}`).toContain(`# TYPE ${name} histogram`);
	const samples = samplesOf(text);
	const counts = samples.filter((s) => matches(s, `${name}_count`, selector));
	for (const count of counts) {
		const key = seriesKey(count.labels);
		const of = (suffix: string): Sample[] =>
			samples.filter((s) => s.name === `${name}${suffix}` && seriesKey(s.labels) === key);
		const bound = (s: Sample): number =>
			s.labels['le'] === '+Inf' ? Infinity : Number(s.labels['le']);
		const buckets = of('_bucket').sort((a, b) => bound(a) - bound(b));
		expect(buckets.length, `buckets of ${key}`).toBeGreaterThan(1);
		expect(bound(buckets.at(-1) as Sample)).toBe(Infinity);
		expect(buckets.at(-1)?.value).toBe(count.value);
		const values = buckets.map((b) => b.value);
		expect(values).toEqual([...values].sort((a, b) => a - b));
		expect(of('_sum')).toHaveLength(1);
	}
	return counts.map((count) => count.labels);
}

// No label of a series of the harness's own metrics is one the test did not expect, and none holds
// a part of what names a person, a room, a message or a session
export function expectNoPersonalData(
	text: string,
	prefix: string,
	allowed: readonly string[],
	secrets: readonly string[]
): void {
	const samples = samplesOf(text).filter((s) => s.name.startsWith(prefix));
	expect(samples.length, `series of ${prefix}`).toBeGreaterThan(0);
	for (const sample of samples) {
		for (const [label, value] of Object.entries(sample.labels)) {
			expect([...allowed, 'le'], `label of ${sample.name}`).toContain(label);
			for (const secret of secrets) expect(value).not.toContain(secret);
			expect(value).not.toMatch(/[@!$]/);
		}
	}
}
