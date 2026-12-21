import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { withPrincipal } from '../src/db/client.js';
import { startTestHarness, type TestHarness } from './helpers/app.js';
import { namedBy, type ScriptedReply } from './helpers/fake-apisix.js';

// POST /v1/meeting-slots, through the harness as a browser of Twake Calendar reaches it. The need is
// the contract of 2026-12-21: the request holds the busy ranges Calendar read with the user's own
// rights, the model reads only the sentence and the displayed names, and the code finds the slots.
//
// The fake model answers a sentence with ONE tool call named `set_meeting_rules`, whose JSON
// arguments are { durationMinutes?, dayPart?, excludedDays?, optional?, period? }, and with no tool
// call when it understands nothing. The ids in `optional` are those of the request's people.

const CALENDAR = 'twake-calendar';
const ORIGIN = 'https://calendar.example.org';
const ALICE = 'alice@test.local';
const SET_RULES = 'set_meeting_rules';

const ME = 'p-me';
const ANA = 'p-ana';
const BOB = 'p-bob';
const NAMES = ['Clémence Moreau', 'Anaïs Durand', 'Bastien Leroy'];
const SENTENCE = 'plutôt en début de semaine prochaine, ZEPHYR';
// A busy range nobody could guess: it must reach neither the model nor the logs
const BUSY_START = '2031-01-07T13:17:43+01:00';
const BUSY_END = '2031-01-07T14:17:43+01:00';

// Monday 6 January 2031 and the days after it, in Paris, far from any present the suite may have
const HORIZON = { start: '2031-01-06', end: '2031-01-17' };
const PERIOD = { start: '2031-01-06', end: '2031-01-10' };
const RULES = {
	durationMinutes: 30,
	dayPart: null,
	excludedDays: [] as string[],
	optional: [] as string[]
};

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		message: null,
		timeZone: 'Europe/Paris',
		horizon: HORIZON,
		period: PERIOD,
		people: [
			{ id: ME, name: NAMES[0], self: true, busy: [] },
			{ id: ANA, name: NAMES[1], self: false, busy: [] },
			{ id: BOB, name: NAMES[2], self: false, busy: [{ start: BUSY_START, end: BUSY_END }] }
		],
		rules: RULES,
		...overrides
	};
}

interface Answer {
	understood: boolean;
	period: { start: string; end: string };
	rules: {
		durationMinutes: number;
		dayPart: string | null;
		excludedDays: string[];
		optional: string[];
	};
	exact: boolean;
	slots: { start: string; end: string; missing: string[] }[];
}

const utc = (answer: Answer): string[] =>
	answer.slots.map((slot) => new Date(slot.start).toISOString());

function reads(rules: Record<string, unknown>, usage?: ScriptedReply['usage']): ScriptedReply {
	return {
		toolCalls: [
			{
				id: 'rules_1',
				type: 'function',
				function: { name: SET_RULES, arguments: JSON.stringify(rules) }
			}
		],
		...(usage === undefined ? {} : { usage })
	};
}

describe('POST /v1/meeting-slots', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			gateway: true,
			env: {
				AUTH_CLIENT_AUDIENCES: CALENDAR,
				CORS_ALLOWED_ORIGINS: ORIGIN,
				// The strictest level: what the harness keeps for troubleshooting must not hold these texts
				LOG_LEVEL: 'debug',
				// This describe asks far more than the default 10 turns a minute as one owner
				ADMISSION_USER_PER_MINUTE: '1000'
			}
		});
	});
	afterAll(async () => {
		await h.close();
	});

	const modelCalls = () => [...h.apisix.llm.calls, ...h.apisix.llm.sorts, ...h.apisix.llm.checks];
	beforeEach(() => {
		h.apisix.llm.calls.length = 0;
		h.apisix.llm.sorts.length = 0;
		h.apisix.llm.checks.length = 0;
		h.apisix.llm.script = () => ({ content: 'Je ne comprends pas.' });
	});

	async function post(
		payload: unknown,
		token?: string | null
	): Promise<{ status: number; json: unknown }> {
		const bearer = token === undefined ? await h.issuer.mint({ sub: ALICE, aud: CALENDAR }) : token;
		const res = await h.app.inject({
			method: 'POST',
			url: '/v1/meeting-slots',
			headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` },
			payload: payload as Record<string, unknown>
		});
		return { status: res.statusCode, json: res.body.length === 0 ? null : res.json() };
	}
	async function ask(overrides: Record<string, unknown> = {}): Promise<Answer> {
		const res = await post(body(overrides));
		expect(res.status).toBe(200);
		return res.json as Answer;
	}
	const withMessage = { message: SENTENCE };

	describe('who may ask', () => {
		it('refuses a call without a token', async () => {
			expect((await post(body(), null)).status).toBe(401);
			expect(modelCalls()).toHaveLength(0);
		});

		it('refuses a token of another audience', async () => {
			const token = await h.issuer.mint({ sub: ALICE, aud: 'somebody-else' });
			expect((await post(body(), token)).status).toBe(401);
		});

		it('takes the token of a client application, and the one of the harness', async () => {
			expect((await post(body())).status).toBe(200);
			const own = await h.issuer.mint({ sub: ALICE });
			expect((await post(body(), own)).status).toBe(200);
		});

		it('lets the browser of an allowed origin read the refusal', async () => {
			const res = await h.app.inject({
				method: 'POST',
				url: '/v1/meeting-slots',
				headers: { origin: ORIGIN },
				payload: body()
			});
			expect(res.statusCode).toBe(401);
			expect(res.headers['access-control-allow-origin']).toBe(ORIGIN);
		});
	});

	describe('the request', () => {
		const days = (n: number): string => `2031-01-${String(n).padStart(2, '0')}`;
		const person = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
			id,
			name: `Name ${id}`,
			self: false,
			busy: [],
			...over
		});
		const crowd = (n: number): Record<string, unknown>[] => [
			person('self', { self: true }),
			...Array.from({ length: n - 1 }, (_, i) => person(`o${i}`))
		];
		const [self, ana, bob] = [
			{ id: ME, name: NAMES[0], self: true, busy: [] },
			{ id: ANA, name: NAMES[1], self: false, busy: [] },
			{ id: BOB, name: NAMES[2], self: false, busy: [] }
		];

		it.each<[string, Record<string, unknown>]>([
			['a message of 501 characters', { message: 'x'.repeat(501) }],
			['an empty message', { message: '' }],
			['no message field', { message: undefined }],
			['a message that is no text', { message: 42 }],
			['an unknown time zone', { timeZone: 'Mars/Olympus' }],
			['no time zone', { timeZone: undefined }],
			['a horizon of 15 days', { horizon: { start: days(6), end: days(20) } }],
			['a horizon that ends before it starts', { horizon: { start: days(10), end: days(6) } }],
			['a horizon that is no date', { horizon: { start: '6 January', end: days(17) } }],
			['a period before the horizon', { period: { start: '2031-01-05', end: days(8) } }],
			['a period after the horizon', { period: { start: days(10), end: days(18) } }],
			['a period that ends before it starts', { period: { start: days(9), end: days(7) } }],
			['one person alone', { people: [self] }],
			['21 people', { people: crowd(21) }],
			['two people with the same id', { people: [self, ana, { ...bob, id: ANA }] }],
			['two people who are the user', { people: [self, { ...ana, self: true }] }],
			['nobody who is the user', { people: [ana, bob] }],
			['a user whose agenda is not visible', { people: [{ ...self, busy: null }, ana] }],
			['an id of 65 characters', { people: [self, { ...ana, id: 'x'.repeat(65) }] }],
			['an empty id', { people: [self, { ...ana, id: '' }] }],
			['an empty name', { people: [self, { ...ana, name: '' }] }],
			['a name of 101 characters', { people: [self, { ...ana, name: 'x'.repeat(101) }] }],
			[
				'a busy range with no offset',
				{
					people: [
						self,
						{ ...ana, busy: [{ start: '2031-01-07T09:00:00', end: '2031-01-07T10:00:00+01:00' }] }
					]
				}
			],
			[
				'a busy range that is no instant',
				{ people: [self, { ...ana, busy: [{ start: 'noon', end: 'later' }] }] }
			],
			['a person with a field of its own', { people: [self, { ...ana, email: 'ana@test.local' }] }],
			['a duration of 14 minutes', { rules: { ...RULES, durationMinutes: 14 } }],
			['a duration of 481 minutes', { rules: { ...RULES, durationMinutes: 481 } }],
			['a day part that is not one', { rules: { ...RULES, dayPart: 'evening' } }],
			['an excluded day that is no date', { rules: { ...RULES, excludedDays: ['Monday'] } }],
			['an optional person nobody knows', { rules: { ...RULES, optional: ['ghost'] } }],
			['the user as optional', { rules: { ...RULES, optional: [ME] } }],
			['no rules', { rules: undefined }],
			['a rule of its own', { rules: { ...RULES, extra: true } }],
			['a field of its own', { extra: true }]
		])('refuses %s with a 400 and says nothing else', async (_, overrides) => {
			const res = await post(body(overrides));
			expect(res.status).toBe(400);
			expect(res.json).toEqual({ error: 'invalid request' });
			expect(modelCalls()).toHaveLength(0);
		});

		it('accepts an excluded day outside the horizon, and it changes nothing', async () => {
			const plain = await ask();
			const res = await post(body({ rules: { ...RULES, excludedDays: ['2030-12-25'] } }));
			expect(res.status).toBe(200);
			expect(utc(res.json as Answer)).toEqual(utc(plain));
		});

		it('refuses a body that is no object', async () => {
			expect((await post([])).status).toBe(400);
			expect((await post({})).status).toBe(400);
		});

		it('takes the limits themselves: a horizon of 14 days, 20 people, a message of 500 characters', async () => {
			const res = await post(
				body({
					horizon: { start: days(6), end: days(19) },
					people: crowd(20),
					message: 'x'.repeat(500)
				})
			);
			expect(res.status).toBe(200);
		});
	});

	describe('without a message', () => {
		it('answers with the slots of the rules received, and calls no model', async () => {
			const answer = await ask();
			expect(answer).toMatchObject({ understood: true, exact: true, period: PERIOD, rules: RULES });
			expect(utc(answer)).toEqual([
				'2031-01-06T08:00:00.000Z',
				'2031-01-06T08:30:00.000Z',
				'2031-01-06T09:00:00.000Z'
			]);
			expect(answer.slots[0]?.start).toMatch(/\+01:00$/);
			expect(modelCalls()).toHaveLength(0);
		});
	});

	describe('with a message', () => {
		it('lets the model change the duration and the part of the day, and finds the slots with them', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 60, dayPart: 'afternoon' });
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(true);
			expect(answer.rules).toEqual({ ...RULES, durationMinutes: 60, dayPart: 'afternoon' });
			expect(utc(answer)).toEqual([
				'2031-01-06T13:00:00.000Z',
				'2031-01-06T14:00:00.000Z',
				'2031-01-06T15:00:00.000Z'
			]);
		});

		it('lets the model replace the period by one inside the horizon', async () => {
			h.apisix.llm.script = () => reads({ period: { start: '2031-01-07', end: '2031-01-07' } });
			const answer = await ask(withMessage);
			expect(answer.period).toEqual({ start: '2031-01-07', end: '2031-01-07' });
			expect(utc(answer)).toEqual([
				'2031-01-07T08:00:00.000Z',
				'2031-01-07T08:30:00.000Z',
				'2031-01-07T09:00:00.000Z'
			]);
		});

		it('adds the excluded days and the optional people it reads to those received', async () => {
			h.apisix.llm.script = () => reads({ excludedDays: ['2031-01-07'], optional: [BOB] });
			const answer = await ask({
				...withMessage,
				rules: { ...RULES, excludedDays: ['2031-01-06'], optional: [ANA] }
			});
			expect([...answer.rules.excludedDays].sort()).toEqual(['2031-01-06', '2031-01-07']);
			expect([...answer.rules.optional].sort()).toEqual([ANA, BOB]);
			expect(utc(answer)[0]).toBe('2031-01-08T08:00:00.000Z');
		});

		it.each<[string, Record<string, unknown>]>([
			['an id nobody knows', { optional: ['ghost'] }],
			['the user as optional', { optional: [ME] }],
			['a day outside the horizon', { excludedDays: ['2030-12-25'] }],
			['a duration under 15 minutes', { durationMinutes: 14 }],
			['a duration over 480 minutes', { durationMinutes: 481 }],
			['a period outside the horizon', { period: { start: '2031-02-03', end: '2031-02-04' } }],
			['a reversed period', { period: { start: '2031-01-09', end: '2031-01-07' } }]
		])('ignores %s in what the model reads, and says it understood nothing', async (_, invalid) => {
			h.apisix.llm.script = () => reads(invalid);
			const answer = await ask({ ...withMessage, rules: { ...RULES, optional: [ANA] } });
			expect(answer.rules).toEqual({ ...RULES, optional: [ANA] });
			expect(answer.period).toEqual(PERIOD);
			expect(answer.understood).toBe(false);
		});

		it('says it understood nothing, keeps the rules and answers 200, when the arguments are not JSON', async () => {
			h.apisix.llm.script = () => ({
				toolCalls: [
					{
						id: 'rules_1',
						type: 'function',
						function: { name: SET_RULES, arguments: '{"durationMinutes": 60, "dayP' }
					}
				]
			});
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(false);
			expect(answer.rules).toEqual(RULES);
			expect(answer.period).toEqual(PERIOD);
			expect(answer.slots).toHaveLength(3);
		});

		it('keeps what the model read well when it read something else wrongly', async () => {
			h.apisix.llm.script = () => reads({ optional: ['ghost', BOB], dayPart: 'morning' });
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(true);
			expect(answer.rules).toEqual({ ...RULES, optional: [BOB], dayPart: 'morning' });
		});

		it('says it did not understand, keeps the rules and still gives slots, when the model reads no rule', async () => {
			const answer = await ask(withMessage);
			expect(answer.understood).toBe(false);
			expect(answer.rules).toEqual(RULES);
			expect(answer.period).toEqual(PERIOD);
			expect(answer.slots).toHaveLength(3);
			expect(modelCalls()).toHaveLength(1);
		});

		it('answers 503 model unavailable when the model fails', async () => {
			h.apisix.llm.script = () => ({ failWith: 500 });
			const res = await post(body(withMessage));
			expect(res.status).toBe(503);
			expect(res.json).toEqual({ error: 'model unavailable' });
		});
	});

	describe('what the model is told and what the call is counted as', () => {
		it('sends the model the names and the message, and no busy range', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			await ask(withMessage);
			expect(h.apisix.llm.calls).toHaveLength(1);
			const sent = JSON.stringify(h.apisix.llm.calls[0]?.request.messages);
			expect(sent).toContain(SENTENCE);
			for (const name of NAMES) expect(sent).toContain(name);
			expect(sent).not.toContain('13:17:43');
			expect(sent).not.toContain('2031-01-07T13');
			expect(sent).not.toContain(BUSY_END);
		});

		it('attributes the call to the user, as harness.meeting-slots started by them, through the gateway', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			await ask(withMessage);
			const calls = modelCalls();
			expect(calls).toHaveLength(1);
			expect(namedBy(calls[0] as never)).toEqual({
				user: `email:${ALICE}`,
				serviceDetail: 'harness.meeting-slots',
				initiator: 'user'
			});
			expect(calls[0]?.via).toBe('ai-gateway');
		});

		it("counts the tokens of the call in the owner's day", async () => {
			const spent = async (): Promise<number> => {
				const rows = await withPrincipal(
					h.db,
					{ id: ALICE },
					(tx) =>
						tx.sql<{ tokens: number }[]>`
						select coalesce(sum(tokens), 0)::int as tokens from usage_daily where owner = ${ALICE}`
				);
				return rows[0]?.tokens ?? 0;
			};
			const before = await spent();
			h.apisix.llm.script = () =>
				reads({ durationMinutes: 45 }, { promptTokens: 120, completionTokens: 30 });
			await ask(withMessage);
			expect((await spent()) - before).toBe(150);
		});
	});

	// Last, so that every request of the file has been made when the logs are read
	describe('what the harness keeps', () => {
		it('writes no name, no sentence and no busy range in any log line, even at the debug level', async () => {
			h.apisix.llm.script = () => reads({ durationMinutes: 45 });
			await ask(withMessage);
			await post(body({ ...withMessage, rules: { ...RULES, durationMinutes: 5 } }));
			const text = JSON.stringify(h.logLines());
			expect(text.length).toBeGreaterThan(0);
			for (const secret of [...NAMES, SENTENCE, 'ZEPHYR', '13:17:43']) {
				expect(text).not.toContain(secret);
			}
		});
	});
});

describe('POST /v1/meeting-slots under admission', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({
			gateway: true,
			env: { AUTH_CLIENT_AUDIENCES: CALENDAR, ADMISSION_USER_PER_MINUTE: '1' }
		});
	});
	afterAll(async () => {
		await h.close();
	});

	async function post(overrides: Record<string, unknown>) {
		const token = await h.issuer.mint({ sub: ALICE, aud: CALENDAR });
		const res = await h.app.inject({
			method: 'POST',
			url: '/v1/meeting-slots',
			headers: { authorization: `Bearer ${token}` },
			payload: body(overrides)
		});
		return { status: res.statusCode, json: res.json() as Record<string, unknown> };
	}

	it('answers 429 with an error when admission refuses a message, calls no model for it, and still serves a call without a message', async () => {
		h.apisix.llm.script = () => reads({ durationMinutes: 45 });
		expect((await post({ message: SENTENCE })).status).toBe(200);
		const refused = await post({ message: SENTENCE });
		expect(refused.status).toBe(429);
		expect(typeof refused.json['error']).toBe('string');
		expect(h.apisix.llm.calls).toHaveLength(1);
		expect((await post({ message: null })).status).toBe(200);
		expect(h.apisix.llm.calls).toHaveLength(1);
	});
});
