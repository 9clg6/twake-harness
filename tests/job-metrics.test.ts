import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { until } from './helpers/activity.js';
import { startTestHarness, TEST_DATABASE_URL, type TestHarness } from './helpers/app.js';
import { expectNoPersonalData, histogramSeries, total } from './helpers/metrics.js';
import { freePort, spawnWorker, type WorkerProcess } from './helpers/process.js';

// What an operator reads of the job queue on the /metrics of the api role, started as a
// deployment starts it, with its turn worker

const WAIT = 'harness_job_wait_seconds';
const FAILED = 'harness_jobs_failed_total';

describe('an operator sees how the jobs of the queue fare', () => {
	let h: TestHarness;
	let role: WorkerProcess;
	let url: string;

	const scrape = async (): Promise<string> => (await fetch(`${url}/metrics`)).text();
	const read = async (name: string, kind: string): Promise<number> =>
		total([await scrape()], name, { kind });

	beforeAll(async () => {
		h = await startTestHarness();
		const port = await freePort();
		url = `http://127.0.0.1:${port}`;
		role = await spawnWorker({
			HARNESS_ROLE: 'api',
			PORT: String(port),
			HOST: '127.0.0.1',
			DATABASE_URL: TEST_DATABASE_URL,
			AUTH_JWKS_URL: h.issuer.jwksUrl.toString(),
			AUTH_ISSUER: h.issuer.issuer,
			AUTH_AUDIENCE: h.issuer.audience,
			APISIX_BASE_URL: h.apisix.baseUrl,
			APISIX_CONSUMER_KEY: h.apisix.consumerKey,
			LLM_MODEL: 'qwen3.8',
			SUGGESTIONS_ENABLED: 'true',
			MATRIX_SERVER_NAME: 'test.local',
			LOG_LEVEL: 'info'
		});
		await until('the api role listens', async () => {
			try {
				return (await fetch(`${url}/metrics`)).ok;
			} catch {
				return false;
			}
		});
	});
	afterAll(async () => {
		await role?.kill('SIGTERM');
		await h?.close();
	});

	// A job of a kind the turn worker runs. A turn or a resume with no payload fails; a suggestion
	// with none is dropped, which ends it well
	async function job(
		kind: 'turn' | 'resume' | 'suggest',
		fields: { status?: string; attempts?: number; due?: number; deferred?: boolean } = {}
	): Promise<string> {
		const rows = await h.db.sql<{ id: string }[]>`
			insert into jobs (kind, payload, status, attempts, created_at, run_after, first_deferred_at)
			values (${kind}, ${'{"owner":"alice@test.local"}'}::jsonb, ${fields.status ?? 'queued'},
				${fields.attempts ?? 0}, now() - interval '1 hour',
				now() + make_interval(secs => ${fields.due ?? 0}),
				${fields.deferred === true ? new Date(Date.now() - 1_800_000) : null})
			returning id`;
		return rows[0]?.id ?? '';
	}

	async function waited(
		kind: 'turn' | 'resume' | 'suggest',
		fields: Parameters<typeof job>[1]
	): Promise<{ wait: number; elapsed: number }> {
		const count = await read(`${WAIT}_count`, kind);
		const sum = await read(`${WAIT}_sum`, kind);
		const queued = performance.now();
		await job(kind, fields);
		// A suggestion with no payload is over, and gone, once claimed
		await until('the job over', async () => {
			// By kind: a deferred job comes back under another id
			return (await h.db.sql`select 1 from jobs where kind = ${kind}`).length === 0;
		});
		expect(await read(`${WAIT}_count`, kind)).toBe(count + 1);
		const wait = (await read(`${WAIT}_sum`, kind)) - sum;
		// In seconds, from before the job was queued until after it was claimed
		return { wait, elapsed: (performance.now() - queued) / 1000 };
	}

	it('counts a job’s wait in seconds from when it was due, not from when it was queued', async () => {
		const { wait, elapsed } = await waited('suggest', { due: -40 });
		expect(wait).toBeGreaterThanOrEqual(40);
		expect(wait).toBeLessThanOrEqual(40 + elapsed);
		expect(histogramSeries(await scrape(), WAIT)).not.toHaveLength(0);
	});

	it('counts the wait of a deferred job from when it was due, not from its deferral', async () => {
		const { wait, elapsed } = await waited('suggest', {
			status: 'deferred',
			due: -20,
			deferred: true
		});
		expect(wait).toBeGreaterThanOrEqual(20);
		expect(wait).toBeLessThanOrEqual(20 + elapsed);
	});

	it('does not count as a wait the delay a job was queued with', async () => {
		const { wait, elapsed } = await waited('suggest', { due: 2 });
		expect(wait).toBeGreaterThanOrEqual(0);
		// It was not due for the first two seconds of what elapsed
		expect(wait).toBeLessThanOrEqual(elapsed - 2);
	});

	it('counts a job failed for good once, and not the tries it was given before', async () => {
		const failed = await read(FAILED, 'resume');
		const id = await job('resume');
		const row = async (): Promise<{ status: string; last_error: string | null } | undefined> =>
			(
				await h.db.sql<{ status: string; last_error: string | null }[]>`
					select status, last_error from jobs where id = ${id}`
			)[0];
		await until('a first try failed', async () => typeof (await row())?.last_error === 'string');
		expect((await row())?.status).toBe('queued');
		expect(await read(FAILED, 'resume')).toBe(failed);
		// Its last try, due at once: the waits between tries are not what is under test
		await h.db.sql`update jobs set attempts = 2, run_after = now() where id = ${id}`;
		await until('the job failed for good', async () => (await row())?.status === 'failed');
		await expect.poll(() => read(FAILED, 'resume'), { timeout: 30_000 }).toBe(failed + 1);
		expect(await read(FAILED, 'suggest')).toBe(0);
		expect(await scrape()).toContain(`# TYPE ${FAILED} counter`);
	});

	it('labels these metrics by the kind of job alone', async () => {
		await job('turn', { attempts: 2 });
		await expect.poll(() => read(FAILED, 'turn'), { timeout: 30_000 }).toBe(1);
		const text = await scrape();
		expectNoPersonalData(text, WAIT, ['kind'], ['alice', 'test.local']);
		expectNoPersonalData(text, FAILED, ['kind'], ['alice', 'test.local']);
	});
});
