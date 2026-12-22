import type { SpendingOrigin } from '../agent/admission.js';
import type { JobKind } from '../jobs/queue.js';
import type { LlmFailureKind, LlmUsage } from '../llm/client.js';
import { makeCounter, makeHistogram } from './series.js';

// In seconds: a model call ends within minutes, a turn makes several, and a job may wait long
// behind its group
const CALL_BOUNDS = [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60, 120];
const TURN_BOUNDS = [0.5, 1, 2.5, 5, 10, 20, 30, 60, 120, 300, 600];
const WAIT_BOUNDS = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900, 3600];

export interface ModelCall {
	// The model asked, and the feature that asked it, as the gateway's services list it
	readonly model: string;
	readonly feature: string;
	readonly outcome: 'ok' | LlmFailureKind;
	readonly durationMs: number;
	readonly usage?: LlmUsage | null;
}

// What a role counts of its own work, beside consent, and serves on its /metrics. No label holds
// personal data: never an owner, a room, a message or a session.
export interface Metrics {
	modelCall(call: ModelCall): void;
	turn(origin: SpendingOrigin, outcome: 'ok' | 'failed', durationMs: number): void;
	// How long after it was due a job was claimed
	jobWaited(kind: JobKind, waitedMs: number): void;
	// A job that failed for good, its tries spent
	jobFailed(kind: JobKind): void;
	// A suggestion the purge forgot, with how it ended and how sure the sorting was of it
	suggestionClosed(outcome: string, probability: number | null): void;
	exposition(): string[];
}

// The tenth the probability falls in, by its lower bound, the last one holding 1
function scoreOf(probability: number | null): string {
	return probability === null
		? 'none'
		: (Math.min(9, Math.floor(probability * 10)) / 10).toFixed(1);
}

export function makeMetrics(): Metrics {
	const calls = makeHistogram('harness_model_call_duration_seconds', CALL_BOUNDS);
	const tokens = makeCounter('harness_model_tokens_total');
	const turns = makeHistogram('harness_turn_duration_seconds', TURN_BOUNDS);
	const waits = makeHistogram('harness_job_wait_seconds', WAIT_BOUNDS);
	const failures = makeCounter('harness_jobs_failed_total');
	const closed = makeCounter('harness_suggestions_closed_total');
	return {
		modelCall: ({ model, feature, outcome, durationMs, usage }) => {
			calls.observe({ model, feature, outcome }, durationMs / 1000);
			if (usage === undefined || usage === null) return;
			tokens.add({ model, feature, kind: 'prompt' }, usage.promptTokens);
			tokens.add({ model, feature, kind: 'completion' }, usage.completionTokens);
		},
		turn: (origin, outcome, durationMs) => {
			turns.observe({ origin, outcome }, durationMs / 1000);
		},
		jobWaited: (kind, waitedMs) => {
			waits.observe({ kind }, waitedMs / 1000);
		},
		jobFailed: (kind) => {
			failures.add({ kind });
		},
		suggestionClosed: (outcome, probability) => {
			closed.add({ outcome, score: scoreOf(probability) });
		},
		exposition: () =>
			[calls, tokens, turns, waits, failures, closed].flatMap((series) => series.lines())
	};
}
