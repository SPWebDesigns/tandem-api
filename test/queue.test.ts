import { eq } from 'drizzle-orm';
import { connect, type Database } from '../src/db/client.js';
import { jobs } from '../src/db/schema.js';
import { backoffMs, createWorker, enqueue } from '../src/jobs/queue.js';

let database: Database;
beforeAll(async () => {
  database = await connect({ pgliteDir: 'memory://' });
});
afterAll(() => database.close());
beforeEach(() => database.db.delete(jobs));

const statusOf = async (id: string) => (await database.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

describe('job queue', () => {
  it('runs due jobs and marks them done', async () => {
    const seen: unknown[] = [];
    const id = (await enqueue(database.db, 'echo', { hello: 'world' }))!;
    const ran = await createWorker(database.db, { echo: async (p) => void seen.push(p) }).drain();
    expect(ran).toBe(1);
    expect(seen).toEqual([{ hello: 'world' }]);
    expect((await statusOf(id)).status).toBe('done');
  });

  it('does not run jobs scheduled for later', async () => {
    await enqueue(database.db, 'echo', {}, { runAt: new Date(Date.now() + 60_000) });
    expect(await createWorker(database.db, { echo: async () => {} }).drain()).toBe(0);
  });

  it('retries with backoff and dead-letters after max attempts', async () => {
    const id = (await enqueue(database.db, 'flaky', {}, { maxAttempts: 2 }))!;
    const worker = createWorker(database.db, {
      flaky: async () => {
        throw new Error('provider timeout');
      },
    });

    await worker.drain();
    let job = await statusOf(id);
    expect(job).toMatchObject({ status: 'queued', attempts: 1, lastError: 'provider timeout' });
    expect(job.runAt.getTime()).toBeGreaterThan(Date.now());

    // Make it due again and fail the last attempt.
    await database.db.update(jobs).set({ runAt: new Date() }).where(eq(jobs.id, id));
    await worker.drain();
    job = await statusOf(id);
    expect(job).toMatchObject({ status: 'dead', attempts: 2 });
  });

  it('deduplicates pending jobs by key', async () => {
    const a = await enqueue(database.db, 'echo', {}, { dedupeKey: 'due:1' });
    const b = await enqueue(database.db, 'echo', {}, { dedupeKey: 'due:1' });
    expect(a).toEqual(expect.any(String));
    expect(b).toBeNull();
  });

  it('never runs a job twice when workers compete', async () => {
    let runs = 0;
    for (let i = 0; i < 20; i++) await enqueue(database.db, 'count', {});
    const handler = { count: async () => void runs++ };
    const results = await Promise.all([1, 2, 3].map(() => createWorker(database.db, handler, { batch: 4 }).drain()));
    expect(results.reduce((a, b) => a + b, 0)).toBe(20);
    expect(runs).toBe(20);
  });

  it('caps exponential backoff', () => {
    expect(backoffMs(1)).toBe(2000);
    expect(backoffMs(3)).toBe(8000);
    expect(backoffMs(30)).toBe(600_000);
  });
});
