import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { enqueueJob } from '../src/jobs/queue.js';
import { until } from './helpers/activity.js';
import { startMatrixHarness, type MatrixTestHarness } from './helpers/matrix-harness.js';
import { expectNoPersonalData, total } from './helpers/metrics.js';

// What an operator reads of the matrix role: the jobs it runs, and the answers it sends

describe('an operator sees what the matrix role sends', () => {
	let h: MatrixTestHarness;
	let room: string;

	const scrape = async (): Promise<string> =>
		(await fetch(`http://127.0.0.1:${h.port}/metrics`)).text();
	const read = async (name: string): Promise<number> =>
		total([await scrape()], name, { kind: 'send' });

	beforeAll(async () => {
		h = await startMatrixHarness();
		const alice = await h.synapse.registerUser('alice');
		room = await h.synapse.createDirectRoom(alice, h.role.creatorUserId);
		await h.synapse.waitForMessage(alice, room, h.role.creatorUserId, (t) => t.includes('/newbot'));
	}, 180_000);
	afterAll(async () => {
		if (h !== undefined) await h.close();
	});

	const sent = (): Record<string, unknown>[] =>
		h.logLines().filter((line) => line['msg'] === 'answer sent' && line['roomId'] === room);

	async function send(replyTo?: string): Promise<Record<string, unknown> | undefined> {
		const before = sent().length;
		await enqueueJob(h.db, {
			kind: 'send',
			payload: {
				asUserId: h.role.creatorUserId,
				roomId: room,
				text: 'Bonjour',
				...(replyTo === undefined ? {} : { replyTo })
			},
			groupKey: `send:${room}`
		});
		await until('the answer is sent', () => sent().length > before);
		return sent().at(-1);
	}

	it('logs which event an answer answers', async () => {
		expect(await send('$asked')).toMatchObject({ replyTo: '$asked' });
	});

	it('logs no event answered for a message that answers none', async () => {
		expect(await send()).not.toHaveProperty('replyTo');
	});

	it('times the wait of the jobs it claims', async () => {
		const count = await read('harness_job_wait_seconds_count');
		await send();
		expect(await read('harness_job_wait_seconds_count')).toBeGreaterThan(count);
	});

	it('counts a job of its own that failed for good', async () => {
		const failed = await read('harness_jobs_failed_total');
		// The last of its tries
		const [job] = await h.db.sql<{ id: string }[]>`
			insert into jobs (kind, payload, attempts) values ('send', '{}'::jsonb, 2) returning id`;
		await until('the job failed for good', async () => {
			const rows = await h.db.sql`
				select 1 from jobs where id = ${job?.id ?? ''} and status = 'failed'`;
			return rows.length === 1;
		});
		await expect
			.poll(() => read('harness_jobs_failed_total'), { timeout: 30_000 })
			.toBe(failed + 1);
		const text = await scrape();
		expectNoPersonalData(text, 'harness_jobs_failed_total', ['kind'], ['alice']);
		expectNoPersonalData(text, 'harness_job_wait_seconds', ['kind'], ['alice']);
	});
});
