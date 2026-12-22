import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { startTestHarness, type TestHarness } from './helpers/app.js';
import { echoScript, lastUserContent, type ScriptedReply } from './helpers/fake-apisix.js';
import { expectNoPersonalData, histogramSeries, samplesOf, total } from './helpers/metrics.js';
import { freePort } from './helpers/process.js';

// What an operator reads on /metrics, and in the log, of the calls to the models and of the turns

const CALLS = 'harness_model_call_duration_seconds';
const TOKENS = 'harness_model_tokens_total';
const TURNS = 'harness_turn_duration_seconds';
const MODEL = 'qwen3.8';
const TURN_CALL = { model: MODEL, feature: 'harness.turn' };

type Selector = Record<string, string>;

async function scrape(h: TestHarness): Promise<string> {
	return (await h.app.inject({ method: 'GET', url: '/metrics' })).body;
}

// What a metric reads now; a test reads it before and after, whatever earlier tests left
async function read(h: TestHarness, name: string, selector: Selector = {}): Promise<number> {
	return total([await scrape(h)], name, selector);
}

async function chat(h: TestHarness, owner: string, message: string): Promise<number> {
	const res = await h.app.inject({
		method: 'POST',
		url: '/v1/chat',
		headers: { authorization: `Bearer ${await h.issuer.mint({ sub: owner })}` },
		payload: { message }
	});
	return res.statusCode;
}

// A model answer the test keeps back until it lets it go. `asked` says the model was asked for it,
// which the fake's own list of calls only says once it answered
interface Held {
	asked: boolean;
	readonly hold: Promise<void>;
	release(): void;
}

// Let go after each test too, so that one that failed leaves no request open
const gates: Held[] = [];

function gate(): Held {
	let release: () => void = () => undefined;
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const held: Held = { asked: false, hold, release };
	gates.push(held);
	return held;
}

function keptBack(model: Held, content = 'Bonjour'): ScriptedReply {
	model.asked = true;
	return { content, hold: model.hold };
}

// Lets a while pass, and tells how long it was, in ms: what a turn held all along took at least
async function lasting(ms: number): Promise<number> {
	const start = performance.now();
	await new Promise((resolve) => setTimeout(resolve, ms));
	return performance.now() - start;
}

// Waits for what another request is about to do, however slow the machine
const SOON = { timeout: 30_000 };

afterEach(() => {
	for (const held of gates.splice(0)) held.release();
});

async function timesAFailedCall(
	h: TestHarness,
	outcome: string,
	reply: ScriptedReply
): Promise<void> {
	h.apisix.llm.script = () => reply;
	const failed = { ...TURN_CALL, outcome };
	const count = await read(h, `${CALLS}_count`, failed);
	const ok = await read(h, `${CALLS}_count`, { outcome: 'ok' });
	const tokens = await read(h, TOKENS);
	expect(await chat(h, `${outcome}@test.local`, 'Bonjour')).toBe(502);
	expect((await read(h, `${CALLS}_count`, failed)) - count).toBeGreaterThanOrEqual(1);
	expect(await read(h, `${CALLS}_count`, { outcome: 'ok' })).toBe(ok);
	expect(await read(h, TOKENS)).toBe(tokens);
	expect(histogramSeries(await scrape(h), CALLS, failed)).toHaveLength(1);
}

describe('an operator sees the calls to the models and the turns', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			env: { ADMISSION_USER_PER_MINUTE: '3' }
		});
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});
	beforeEach(() => {
		h.apisix.llm.script = echoScript;
		h.apisix.llm.calls.length = 0;
	});

	it('times a call that answered, by model, feature and outcome, in seconds', async () => {
		const model = gate();
		h.apisix.llm.script = () => keptBack(model);
		const ok = { ...TURN_CALL, outcome: 'ok' };
		const count = await read(h, `${CALLS}_count`, ok);
		const sum = await read(h, `${CALLS}_sum`, ok);
		const sent = performance.now();
		const answered = chat(h, 'ok@test.local', 'Bonjour');
		await expect.poll(() => model.asked, SOON).toBe(true);
		const held = await lasting(200);
		model.release();
		expect(await answered).toBe(200);
		const elapsed = performance.now() - sent;
		expect((await read(h, `${CALLS}_count`, ok)) - count).toBe(1);
		// In seconds: no less than the model was held, no more than the whole request took
		const took = (await read(h, `${CALLS}_sum`, ok)) - sum;
		expect(took).toBeGreaterThanOrEqual(held / 1000);
		expect(took).toBeLessThanOrEqual(elapsed / 1000);
		expect(histogramSeries(await scrape(h), CALLS, ok)).toHaveLength(1);
	});

	it('adds the tokens the model reports, prompt and completion apart', async () => {
		h.apisix.llm.script = () => ({
			content: 'Bonjour',
			usage: { promptTokens: 1234, completionTokens: 56 }
		});
		const prompt = { ...TURN_CALL, kind: 'prompt' };
		const completion = { ...TURN_CALL, kind: 'completion' };
		const before = [await read(h, TOKENS, prompt), await read(h, TOKENS, completion)];
		expect(await chat(h, 'tokens@test.local', 'Bonjour')).toBe(200);
		expect((await read(h, TOKENS, prompt)) - (before[0] ?? 0)).toBe(1234);
		expect((await read(h, TOKENS, completion)) - (before[1] ?? 0)).toBe(56);
		expect(await scrape(h)).toContain(`# TYPE ${TOKENS} counter`);
	});

	it('adds no token for a model that reports no usage, and still times its call', async () => {
		h.apisix.llm.script = () => ({ content: 'Bonjour', usage: null });
		const tokens = await read(h, TOKENS);
		const calls = await read(h, `${CALLS}_count`, { outcome: 'ok' });
		expect(await chat(h, 'usage@test.local', 'Bonjour')).toBe(200);
		expect(await read(h, `${CALLS}_count`, { outcome: 'ok' })).toBe(calls + 1);
		expect(await read(h, TOKENS)).toBe(tokens);
	});

	it.each([
		['http', 'the gateway answers an error', { failWith: 503 }],
		['answer', 'the answer is a page, not a completion', { html: '<html>Bad gateway</html>' }]
	] as const)('times a call that failed as %s, when %s', async (outcome, _, reply) => {
		await timesAFailedCall(h, outcome, reply);
	});

	it('times a turn of the owner that ended well, and one that failed', async () => {
		const ok = { origin: 'owner', outcome: 'ok' };
		const failed = { origin: 'owner', outcome: 'failed' };
		const before = [await read(h, `${TURNS}_count`, ok), await read(h, `${TURNS}_count`, failed)];
		expect(await chat(h, 'turn@test.local', 'Bonjour')).toBe(200);
		h.apisix.llm.script = () => ({ failWith: 503 });
		expect(await chat(h, 'turn@test.local', 'Bonjour encore')).toBe(502);
		expect((await read(h, `${TURNS}_count`, ok)) - (before[0] ?? 0)).toBe(1);
		expect((await read(h, `${TURNS}_count`, failed)) - (before[1] ?? 0)).toBe(1);
		expect(histogramSeries(await scrape(h), TURNS).length).toBeGreaterThanOrEqual(2);
	});

	it('times a turn an activity woke apart from the owner’s own', async () => {
		const woken = { origin: 'event', outcome: 'ok' };
		const count = await read(h, `${TURNS}_count`, woken);
		const result = await h.app.agent.runOwnerTurn({
			principal: { id: 'woken@test.local' },
			target: { kind: 'new' },
			message: '[event] La tâche WEB-12 t’a été assignée.',
			log: h.app.log,
			origin: 'event',
			event: { id: 'event-1', type: 'com.twake.tasks.task.assigned.v1' }
		});
		expect(result.kind).toBe('ok');
		expect((await read(h, `${TURNS}_count`, woken)) - count).toBe(1);
	});

	it('counts in a turn’s time what it waited for the turn before it', async () => {
		const model = gate();
		h.apisix.llm.script = (request) =>
			lastUserContent(request) === 'slow' ? keptBack(model) : { content: 'Bonjour' };
		const sum = await read(h, `${TURNS}_sum`);
		const sent = performance.now();
		const first = chat(h, 'wait@test.local', 'slow');
		await expect.poll(() => model.asked, SOON).toBe(true);
		const second = chat(h, 'wait@test.local', 'fast');
		await expect.poll(() => read(h, 'harness_turns_queued'), SOON).toBe(1);
		// Held longer than the first ran alone, so that its time alone cannot pass for both
		const held = await lasting(performance.now() - sent + 500);
		model.release();
		expect(await Promise.all([first, second])).toEqual([200, 200]);
		const elapsed = performance.now() - sent;
		// Both turns ran all through the while measured, one of them waiting: no speed of the host
		// can make their times add to less than twice it, unless a wait is left out
		const took = (await read(h, `${TURNS}_sum`)) - sum;
		expect(took).toBeGreaterThanOrEqual((2 * held) / 1000);
		// In seconds: neither turn can have taken longer than the two requests did
		expect(took).toBeLessThanOrEqual((2 * elapsed) / 1000);
	});

	it('does not count a turn refused as busy among the turns, which the refusals already count', async () => {
		const owner = 'busy@test.local';
		for (let i = 0; i < 3; i += 1) expect(await chat(h, owner, 'Bonjour')).toBe(200);
		const turns = await read(h, `${TURNS}_count`);
		const refused = await read(h, 'harness_turns_refused_total');
		expect(await chat(h, owner, 'Bonjour')).toBe(429);
		expect(await read(h, 'harness_turns_refused_total')).toBe(refused + 1);
		expect(await read(h, `${TURNS}_count`)).toBe(turns);
		const outcomes = samplesOf(await scrape(h))
			.filter((s) => s.name === `${TURNS}_count`)
			.map((s) => s.labels['outcome']);
		expect(outcomes.length).toBeGreaterThan(0);
		expect(outcomes.filter((o) => o !== 'ok' && o !== 'failed')).toEqual([]);
	});

	it('does not count a turn that never reached its model, such as one of a session that is not there', async () => {
		const turns = await read(h, `${TURNS}_count`);
		const result = await h.app.agent.runOwnerTurn({
			principal: { id: 'missing@test.local' },
			target: { kind: 'id', id: randomUUID() },
			message: 'Bonjour',
			log: h.app.log
		});
		expect(result.kind).toBe('missing');
		expect(await read(h, `${TURNS}_count`)).toBe(turns);
	});

	it('counts as failed a turn that ended on an error nothing expected', async () => {
		const failed = { origin: 'owner', outcome: 'failed' };
		const count = await read(h, `${TURNS}_count`, failed);
		await expect(
			h.app.agent.runOwnerTurn({
				principal: { id: 'thrown@test.local' },
				target: { kind: 'new' },
				message: 'Bonjour',
				log: h.app.log,
				held: () => Promise.reject(new Error('the database is gone'))
			})
		).rejects.toThrow('the database is gone');
		expect((await read(h, `${TURNS}_count`, failed)) - count).toBe(1);
	});

	it('logs how long a turn took and which model answered', async () => {
		const model = gate();
		h.apisix.llm.script = () => keptBack(model);
		const since = h.logLines().length;
		const answered = chat(h, 'log@test.local', 'Bonjour');
		await expect.poll(() => model.asked, SOON).toBe(true);
		const held = await lasting(200);
		model.release();
		expect(await answered).toBe(200);
		const finished = h
			.logLines()
			.slice(since)
			.filter((line) => line['msg'] === 'turn finished');
		expect(finished).toMatchObject([{ model: MODEL, durationMs: expect.any(Number) }]);
		expect(finished[0]?.['durationMs']).toBeGreaterThanOrEqual(Math.floor(held));
	});

	it('labels these metrics by model, feature, origin and outcome, never by a person', async () => {
		expect(await chat(h, 'labels@test.local', 'Budget secret')).toBe(200);
		const text = await scrape(h);
		const secrets = ['labels', 'test.local', 'Budget'];
		expectNoPersonalData(text, CALLS, ['model', 'feature', 'outcome'], secrets);
		expectNoPersonalData(text, TOKENS, ['model', 'feature', 'kind'], secrets);
		expectNoPersonalData(text, TURNS, ['origin', 'outcome'], secrets);
	});
});

// Apart: its short limit would fail the calls the tests above hold
describe('an operator sees a model that does not answer in time', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({ env: { LLM_TIMEOUT_MS: '1000' } });
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});

	it('times the call as a timeout', async () => {
		await timesAFailedCall(h, 'timeout', { content: 'late', hold: gate().hold });
	});
});

describe('an operator sees a model that cannot be reached', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			env: { APISIX_BASE_URL: `http://127.0.0.1:${await freePort()}` }
		});
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});

	it('times the call as a network failure', async () => {
		expect(await chat(h, 'network@test.local', 'Bonjour')).toBe(502);
		expect(
			await read(h, `${CALLS}_count`, { ...TURN_CALL, outcome: 'network' })
		).toBeGreaterThanOrEqual(1);
	});
});
