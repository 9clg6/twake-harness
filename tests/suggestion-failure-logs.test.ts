import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { startTurnWorker } from '../src/agent/turn-worker.js';
import { saveAssistant } from '../src/assistants/repository.js';
import { withPrincipal } from '../src/db/client.js';
import type { Job, JobKind } from '../src/jobs/queue.js';
import { startTestHarness, type TestHarness } from './helpers/app.js';
import { grantConsent } from './helpers/consents.js';
import { MEETING_CATALOG } from './helpers/fake-apisix.js';

// A job of a suggestion or of an availability that failed tells the operator where in the code,
// without the error's message, which may quote a message of a channel

const OWNER = 'alice@test.local';
const SECRET = 'rendez-vous chez le cardiologue';

describe('a suggestion or an availability job that failed', () => {
	let h: TestHarness;
	let worker: ReturnType<typeof startTurnWorker>;

	beforeAll(async () => {
		h = await startTestHarness({
			env: { SUGGESTIONS_ENABLED: 'true', MATRIX_SERVER_NAME: 'test.local' }
		});
		h.apisix.contracts.spec = MEETING_CATALOG;
		await h.app.agent.contracts.load();
		await withPrincipal(h.db, { id: OWNER }, async (tx) => {
			await tx.sql`insert into principals (id, actions)
				values (${OWNER}, ${'["chat","contracts.call","contracts.act"]'}::jsonb)`;
			await saveAssistant(tx, {
				owner: OWNER,
				userId: '@twake-space-assistant-alice:test.local',
				name: 'Jarvis',
				roomId: '!assistant:test.local'
			});
		});
		await h.db.sql`insert into assistant_rooms (room_id, owner, user_id)
			values ('!assistant:test.local', ${OWNER}, '@twake-space-assistant-alice:test.local')`;
		await grantConsent(h.db, OWNER, 'calendar', 'read');
		// Passes are driven by hand
		worker = startTurnWorker({
			db: h.db,
			agent: h.app.agent,
			log: h.app.log,
			locale: h.config.locale,
			turn: h.config.turn,
			requestLifetimeMs: h.config.consent.requestLifetimeMs,
			suggestions: { config: h.config, space: null },
			pollIntervalMs: 3_600_000
		});
	});
	afterAll(async () => {
		if (worker !== undefined) await worker.stop();
		if (h !== undefined) await h.close();
	});

	async function passed(
		kind: JobKind,
		payload: unknown,
		msg: string,
		quoted = SECRET
	): Promise<void> {
		const job: Job = {
			id: 1,
			kind,
			payload,
			holder: 'test',
			attempts: 1,
			deferrals: 0,
			deferredForMs: 0
		};
		await worker.pass(job);
		const lines = h.logLines().filter((line) => line['msg'] === msg);
		expect(lines).toHaveLength(1);
		const line = lines[0] ?? {};
		expect(line).toHaveProperty('at');
		// One string of stack frames, each naming a place in the code, and nothing else of the error
		expect(line['at']).toEqual(expect.any(String));
		const at = String(line['at']).trim().split('\n');
		expect(at.length).toBeGreaterThan(0);
		for (const frame of at) expect(frame.trim()).toMatch(/^(at )?.*:\d+:\d+\)?$/);
		expect(at.join('\n')).toContain('/src/');
		expect(JSON.stringify(line)).not.toContain(quoted);
	}

	it('says where a suggestion failed, never what the error says', async () => {
		h.apisix.llm.script = (request) =>
			request.messages.at(-1)?.role === 'tool'
				? { content: 'NONE' }
				: {
						toolCalls: [
							{
								id: 'call_monday',
								type: 'function',
								function: {
									name: 'create_meeting',
									arguments: JSON.stringify({
										body: {
											title: 'Point',
											start: '2026-10-12T09:30:00+02:00',
											end: '2026-10-12T09:45:00+02:00',
											attendees: ['bob@test.local']
										}
									})
								}
							}
						]
					};
		// The database refuses to keep the suggestion, with an error that quotes a message
		await h.db.sql.unsafe(`
			create function quote_a_message() returns trigger language plpgsql as
				$$ begin raise exception '${SECRET}'; end $$;
			create trigger quote_a_message before insert on suggestions
				for each row execute function quote_a_message();`);
		try {
			await passed(
				'suggest',
				{
					owner: OWNER,
					roomId: '!channel:test.local',
					eventId: '$failing',
					at: Date.now(),
					quoted: [{ author: '@bob:test.local', email: 'bob@test.local', text: 'Lundi ?' }]
				},
				'suggestion failed'
			);
		} finally {
			await h.db.sql.unsafe('drop function quote_a_message() cascade');
		}
	});

	it('says where an availability failed, never what the error says', async () => {
		// The database fails the job's reads, with an error that names what it looked for
		await h.db.sql.unsafe('alter table availability_requests rename to availability_kept');
		try {
			await passed(
				'availability',
				{ owner: OWNER, organizer: 'bob@test.local', requestId: 'request-1' },
				'availability failed',
				'does not exist'
			);
		} finally {
			await h.db.sql.unsafe('alter table availability_kept rename to availability_requests');
		}
	});
});
