// The series of /metrics, in the Prometheus text format, a line each; one shows once it counted

export type Labels = Readonly<Record<string, string>>;

export interface Counter {
	add(labels: Labels, n?: number): void;
	lines(): string[];
}

export interface Histogram {
	observe(labels: Labels, value: number): void;
	lines(): string[];
}

function escapeLabel(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function keyOf(labels: Labels): string {
	return Object.entries(labels)
		.map(([label, value]) => `${label}="${escapeLabel(value)}"`)
		.join(',');
}

export function makeCounter(name: string): Counter {
	const counts = new Map<string, number>();
	return {
		add: (labels, n = 1) => {
			const key = keyOf(labels);
			counts.set(key, (counts.get(key) ?? 0) + n);
		},
		lines: () =>
			counts.size === 0
				? []
				: [`# TYPE ${name} counter`, ...[...counts].map(([key, n]) => `${name}{${key}} ${n}`)]
	};
}

// `bounds` are the upper bounds of the buckets, ascending; the one of +Inf is added
export function makeHistogram(name: string, bounds: readonly number[]): Histogram {
	const series = new Map<string, { buckets: number[]; sum: number; count: number }>();
	return {
		observe: (labels, value) => {
			const key = keyOf(labels);
			const found = series.get(key) ?? { buckets: bounds.map(() => 0), sum: 0, count: 0 };
			found.buckets = found.buckets.map((n, i) => (value <= (bounds[i] ?? 0) ? n + 1 : n));
			found.sum += value;
			found.count += 1;
			series.set(key, found);
		},
		lines: () =>
			series.size === 0
				? []
				: [
						`# TYPE ${name} histogram`,
						...[...series].flatMap(([key, { buckets, sum, count }]) => [
							...bounds.map((le, i) => `${name}_bucket{${key},le="${le}"} ${buckets[i]}`),
							`${name}_bucket{${key},le="+Inf"} ${count}`,
							`${name}_sum{${key}} ${sum}`,
							`${name}_count{${key}} ${count}`
						])
					]
	};
}
