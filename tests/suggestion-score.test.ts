import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTurnWorker } from '../src/agent/turn-worker.js';
import { saveAssistant } from '../src/assistants/repository.js';
import { insertPendingCall } from '../src/consents/repository.js';
import { withPrincipal } from '../src/db/client.js';
import { ensurePrincipal } from '../src/principals/repository.js';
import { SUGGEST_MAX_AGE_MS } from '../src/suggestions/job.js';
import { makeSuggestionIntake } from '../src/suggestions/intake.js';
import { recordSuggestion } from '../src/suggestions/repository.js';
import { makeDecisionModel } from '../src/suggestions/sort.js';
import { startWorkerRole } from '../src/worker/role.js';
import { logSink, until } from './helpers/activity.js';
import { startTestHarness, type TestHarness } from './helpers/app.js';
import { makeClient } from './helpers/client.js';
import { grantConsent } from './helpers/consents.js';
import {
	MEETING_CATALOG,
	toolsOf,
	type ChatRequest,
	type ScriptedReply
} from './helpers/fake-apisix.js';
import { expectNoPersonalData, samplesOf } from './helpers/metrics.js';

// How sure the sorting was of each suggestion, followed from the message of a channel to the
// hourly purge that forgets the suggestion, which counts how it ended

const CLOSED = 'harness_suggestions_closed_total';
const BOB = 'bob@test.local';

const toolCall = (name: string, args: unknown): ScriptedReply => ({
	content: 'Lundi vous convient.',
	toolCalls: [
		{ id: 'call_propose', type: 'function', function: { name, arguments: JSON.stringify(args) } }
	]
});

// A literal model: it prepares a meeting on Monday, or on Tuesday once told that one was declined.
// In a listened conversation, whose model has a tool of its own, it names a day and a time
const proposeMonday = (request: ChatRequest): ScriptedReply => {
	if (request.messages.at(-1)?.role === 'tool') return { content: 'NONE' };
	if (toolsOf(request).includes('propose_meeting')) {
		const today = /ISO 8601: (\d{4}-\d{2}-\d{2})T/.exec(request.messages[0]?.content ?? '')?.[1];
		const day = new Date(Date.parse(`${today}T12:00:00Z`) + 3 * 86_400_000);
		return toolCall('propose_meeting', {
			day: day.toISOString().slice(0, 10),
			time: '10:00',
			duration: 30,
			title: 'Point lundi'
		});
	}
	const declined = request.messages.some((m) => (m.content ?? '').includes('declined-proposal'));
	const date = declined ? '2026-10-13' : '2026-10-12';
	return toolCall('create_meeting', {
		body: {
			title: 'Point lundi',
			start: `${date}T09:30:00+02:00`,
			end: `${date}T09:45:00+02:00`,
			attendees: [BOB]
		}
	});
};

const ENV = {
	SUGGESTIONS_ENABLED: 'true',
	MATRIX_SERVER_NAME: 'test.local',
	MATRIX_MAIL_DOMAIN: 'test.local'
};

// What a new worker role counts in the purge it makes as it starts, once `done` says it is over
async function purgedByAWorker(
	h: TestHarness
): Promise<{ metrics: string; lines: Record<string, unknown>[] }> {
	const sink = logSink();
	const worker = await startWorkerRole({
		config: { ...h.config, role: 'worker' },
		db: h.db,
		logStream: sink.stream
	});
	try {
		await until('the purge', () => sink.lines().some((l) => l['msg'] === 'suggestions purged'));
		const metrics = (await worker.app.inject({ method: 'GET', url: '/metrics' })).body;
		return { metrics, lines: sink.lines() };
	} finally {
		await worker.stop();
	}
}

const closed = (metrics: string): [string, number][] =>
	samplesOf(metrics)
		.filter((s) => s.name === CLOSED)
		.map((s): [string, number] => [`${s.labels['outcome']} ${s.labels['score']}`, s.value])
		.sort(([a], [b]) => a.localeCompare(b));

// A suggestion old enough to be forgotten, its call closed in the way given
async function closeAndAge(h: TestHarness, owner: string, status: string): Promise<void> {
	await withPrincipal(h.db, { id: owner }, async (tx) => {
		await tx.sql`
			update pending_calls set status = ${status}, arguments = null,
				created_at = now() - interval '2 days'
			where owner = ${owner}`;
		await tx.sql`
			update suggestions set created_at = now() - interval '2 days' where owner = ${owner}`;
	});
}

// A suggestion with nothing of a sorting, as the rows of before
async function olderSuggestion(h: TestHarness, owner: string): Promise<void> {
	await withPrincipal(h.db, { id: owner }, async (tx) => {
		await ensurePrincipal(tx, { id: owner });
		const id = await insertPendingCall(tx, {
			owner,
			tool: 'create_meeting',
			contract: 'calendar',
			domain: 'calendar',
			level: 'write',
			reasons: ['event_turn', 'high_risk'],
			arguments: { body: { title: 'Sync', start: '2026-10-09T08:00:00Z' } },
			previewDigest: null,
			correlationId: null,
			origin: 'suggestion',
			sessionId: null,
			request: 'Create the meeting?'
		});
		await recordSuggestion(tx, owner, {
			pendingCallId: id,
			roomId: '!channel:test.local',
			startsAt: new Date('2026-10-09T08:00:00Z'),
			endsAt: new Date('2026-10-09T08:30:00Z'),
			attempt: 0
		});
	});
}

describe('an operator sees how the suggestions ended, by how sure the sorting was', () => {
	let h: TestHarness;
	let worker: ReturnType<typeof startTurnWorker>;
	// The present the suggestions read, moved by the test alone that waits out a window
	let moment: Date | null = null;
	const clock = { now: (): Date => moment ?? new Date() };

	beforeAll(async () => {
		h = await startTestHarness({ env: ENV, clock });
		h.apisix.contracts.handler = (call) =>
			call.path.endsWith('/freebusy')
				? { status: 200, body: { start: '', end: '', free: true, busy: [] } }
				: { status: 200, body: { slots: [] } };
		h.apisix.contracts.spec = MEETING_CATALOG;
		for (const app of h.apps) await app.agent.contracts.load();
		h.apisix.llm.script = proposeMonday;
		worker = startTurnWorker({
			db: h.db,
			agent: h.app.agent,
			log: h.app.log,
			locale: h.config.locale,
			turn: h.config.turn,
			requestLifetimeMs: h.config.consent.requestLifetimeMs,
			suggestions: { config: h.config, space: null },
			pollIntervalMs: 100,
			clock
		});
	});
	afterAll(async () => {
		if (worker !== undefined) await worker.stop();
		if (h !== undefined) await h.close();
	});

	// A new owner whose assistant writes to them in a room of its own
	async function ownerNamed(name: string): Promise<string> {
		const owner = `${name}@test.local`;
		const userId = `@twake-space-assistant-${name}:test.local`;
		const own = `!${name}-assistant:test.local`;
		await withPrincipal(h.db, { id: owner }, async (tx) => {
			await tx.sql`insert into principals (id, actions)
				values (${owner}, ${'["chat","contracts.call","contracts.act"]'}::jsonb)`;
			await saveAssistant(tx, { owner, userId, name: 'Jarvis', roomId: own });
		});
		await h.db.sql`
			insert into assistant_rooms (room_id, owner, user_id) values (${own}, ${owner}, ${userId})`;
		await grantConsent(h.db, owner, 'calendar', 'read');
		return owner;
	}

	async function suggestionsOf(owner: string): Promise<number> {
		const rows = await withPrincipal(
			h.db,
			{ id: owner },
			(tx) => tx.sql`select 1 from suggestions where owner = ${owner}`
		);
		return rows.length;
	}

	// A message of a channel that becomes a suggestion for a new owner: sorted by the decision model
	// with the probability given, or by the words alone without one
	async function suggested(name: string, probability: number | null): Promise<string> {
		const owner = await ownerNamed(name);
		if (probability !== null) h.apisix.llm.probabilities = { meeting: probability };
		const intake = makeSuggestionIntake({
			config: h.config,
			db: h.db,
			log: h.app.log,
			...(probability === null ? {} : { llm: makeDecisionModel(h.config.llm.route, 'decider') })
		});
		const room = `!channel-${name}:test.local`;
		await intake.onMessage(room, {
			sender: BOB.replace('bob@', '@bob:'),
			eventId: `$before-${name}`,
			text: 'On se voit quand ?'
		});
		await intake.onMessage(room, {
			sender: `@${name}:test.local`,
			eventId: `$message-${name}`,
			text: 'On se voit lundi à 10h ?'
		});
		intake.stop();
		await until(`a suggestion for ${name}`, async () => (await suggestionsOf(owner)) === 1);
		return owner;
	}

	it('counts each suggestion the purge forgets once, by outcome and tenth of probability', async () => {
		const plan: [string, number | null, string, string | null][] = [
			['one', 1, 'approved', null],
			['nearly', 0.95, 'approved', null],
			['half', 0.5, 'expired', null],
			['under', 0.59, 'expired', null],
			['six', 0.6, 'superseded', null],
			['silent', 0.7, 'refused', null],
			['later', 0.8, 'refused', 'another_time'],
			['useless', 0.85, 'refused', 'not_useful'],
			['words', null, 'approved', null],
			// The decision model answered what was not asked: the words decided
			['odd', 3, 'approved', null]
		];
		for (const [name, probability, status, reason] of plan) {
			const owner = await suggested(name, probability);
			if (reason !== null) {
				await withPrincipal(
					h.db,
					{ id: owner },
					(tx) => tx.sql`update suggestions set refusal_reason = ${reason} where owner = ${owner}`
				);
			}
			await closeAndAge(h, owner, status);
		}
		await olderSuggestion(h, 'older@test.local');
		await closeAndAge(h, 'older@test.local', 'approved');

		const expected: [string, number][] = [
			['accepted 0.9', 2],
			['accepted none', 3],
			['expired 0.5', 2],
			['refused 0.7', 1],
			['refused_another_time 0.8', 1],
			['refused_not_useful 0.8', 1],
			['superseded 0.6', 1]
		];
		const { metrics } = await purgedByAWorker(h);
		expect(closed(metrics)).toEqual(expected);
		expect(metrics).toContain(`# TYPE ${CLOSED} counter`);
		expectNoPersonalData(metrics, CLOSED, ['outcome', 'score'], ['test.local', 'older']);
	});

	it('counts a second try at another time as of no probability, apart from the first', async () => {
		const owner = await suggested('retried', 0.95);
		const [first] = await withPrincipal(
			h.db,
			{ id: owner },
			(tx) => tx.sql<{ id: string }[]>`select id from pending_calls where owner = ${owner}`
		);
		const refused = await makeClient(h).post(owner, `/v1/pending-calls/${first?.id}/refuse`, {
			reason: 'another_time'
		});
		expect(refused.status).toBe(200);
		await until('the second try', async () => (await suggestionsOf(owner)) === 2);
		await withPrincipal(h.db, { id: owner }, async (tx) => {
			await tx.sql`update pending_calls set status = 'approved', arguments = null
				where owner = ${owner} and status = 'open'`;
			await tx.sql`update pending_calls set created_at = now() - interval '2 days'
				where owner = ${owner}`;
			await tx.sql`update suggestions set created_at = now() - interval '2 days'
				where owner = ${owner}`;
		});
		const { metrics } = await purgedByAWorker(h);
		expect(closed(metrics)).toEqual([
			['accepted none', 1],
			['refused_another_time 0.9', 1]
		]);
	});

	it('keeps the probability of a suggestion made in a listened conversation', async () => {
		const owner = await ownerNamed('listener');
		h.apisix.llm.probabilities = { meeting: 0.75 };
		const intake = makeSuggestionIntake({
			config: h.config,
			db: h.db,
			log: h.app.log,
			llm: makeDecisionModel(h.config.llm.route, 'decider')
		});
		await intake.onMessage(
			'!listened:test.local',
			{ sender: BOB.replace('bob@', '@bob:'), eventId: '$listened', text: 'ok pour lundi ?' },
			owner,
			BOB
		);
		intake.stop();
		// The invitee's assistant is asked first: the window then closes on its silence, and the
		// suggestion is made from the owner's calendar alone
		await until('the invitee is asked', async () => {
			const rows = await withPrincipal(
				h.db,
				{ id: owner },
				(tx) => tx.sql`select 1 from availability_requests where organizer = ${owner}`
			);
			return rows.length === 1;
		});
		moment = new Date(Date.now() + SUGGEST_MAX_AGE_MS + 1);
		try {
			await until('the suggestion', async () => (await suggestionsOf(owner)) === 1);
		} finally {
			moment = null;
		}
		await closeAndAge(h, owner, 'approved');
		const { metrics } = await purgedByAWorker(h);
		expect(closed(metrics)).toEqual([['accepted 0.7', 1]]);
	});

	it('counts nothing of a purge rolled back, and counts the rest', async () => {
		const kept = 'rolledback@test.local';
		const gone = 'committed@test.local';
		for (const [owner, status] of [
			[kept, 'approved'],
			[gone, 'expired']
		] as const) {
			await olderSuggestion(h, owner);
			await closeAndAge(h, owner, status);
		}
		// The purge of this owner fails at the commit, once all it does is done
		await h.db.sql.unsafe(`
			create function refuse_purge() returns trigger language plpgsql as
				$$ begin raise exception 'refused at commit'; end $$;
			create constraint trigger refuse_purge after delete on suggestions
				deferrable initially deferred for each row
				when (old.owner = '${kept}') execute function refuse_purge();`);
		try {
			const { metrics, lines } = await purgedByAWorker(h);
			expect(lines.some((l) => l['msg'] === 'suggestion purge of an owner failed')).toBe(true);
			expect(closed(metrics)).toEqual([['expired none', 1]]);
		} finally {
			await h.db.sql.unsafe('drop function refuse_purge() cascade');
		}
	});

	it('logs, of a message sorted, which one it was and whether it was caught', async () => {
		const sorted = async (
			eventId: string,
			probability: number,
			text: string
		): Promise<Record<string, unknown> | undefined> => {
			h.apisix.llm.probabilities = { meeting: probability };
			const intake = makeSuggestionIntake({
				config: h.config,
				db: h.db,
				log: h.app.log,
				llm: makeDecisionModel(h.config.llm.route, 'decider')
			});
			await intake.onMessage(`!sorted-${eventId}:test.local`, {
				sender: '@one:test.local',
				eventId,
				text
			});
			intake.stop();
			const line = h
				.logLines()
				.filter((l) => l['msg'] === 'channel sorted')
				.at(-1);
			expect(JSON.stringify(line)).not.toContain(text);
			return line;
		};
		const meeting = 'On se voit lundi à 10h ?';
		const other = 'Le budget est validé.';
		expect(await sorted('$yes', 0.9, other)).toMatchObject({ eventId: '$yes', caught: true });
		expect(await sorted('$no', 0.05, meeting)).toMatchObject({ eventId: '$no', caught: false });
		// No probability: what the words decided
		expect(await sorted('$words', 3, meeting)).toMatchObject({
			eventId: '$words',
			probability: null,
			caught: true
		});
		expect(await sorted('$nothing', 3, other)).toMatchObject({
			eventId: '$nothing',
			probability: null,
			caught: false
		});
	});
});

describe('an operator sees how the suggestions ended with the statistics on', () => {
	let h: TestHarness;
	beforeAll(async () => {
		h = await startTestHarness({ env: { ...ENV, STATISTICS_ENABLED: 'true' } });
	});
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});

	// With the statistics off, the default, the suite above counts them
	it('counts them as with the statistics off', async () => {
		expect(h.config.statistics).not.toBeNull();
		await olderSuggestion(h, 'counted@test.local');
		await closeAndAge(h, 'counted@test.local', 'approved');
		const { metrics } = await purgedByAWorker(h);
		expect(closed(metrics)).toEqual([['accepted none', 1]]);
	});
});
