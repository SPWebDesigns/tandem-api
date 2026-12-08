import { and, eq, lte, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { jobs } from '../db/schema.js';

export interface EnqueueOptions {
  runAt?: Date;
  maxAttempts?: number;
  /** While a job with this key is queued or running, enqueueing another is a no-op. */
  dedupeKey?: string;
}

export async function enqueue(db: Db, type: string, payload: Record<string, unknown>, opts: EnqueueOptions = {}) {
  const [job] = await db
    .insert(jobs)
    .values({
      type,
      payload,
      runAt: opts.runAt ?? new Date(),
      maxAttempts: opts.maxAttempts ?? 5,
      dedupeKey: opts.dedupeKey,
    })
    .onConflictDoNothing()
    .returning({ id: jobs.id });
  return job?.id ?? null;
}

export type JobHandler = (payload: Record<string, unknown>, ctx: { db: Db; attempt: number }) => Promise<void>;

/** Exponential backoff with a cap: 2s, 4s, 8s … up to 10 minutes. */
export const backoffMs = (attempt: number) => Math.min(2 ** attempt * 1000, 10 * 60 * 1000);

/**
 * Claims up to `batch` due jobs atomically. `FOR UPDATE SKIP LOCKED` lets any
 * number of workers poll the same table without double-processing a job.
 */
async function claim(db: Db, batch: number) {
  return db.transaction(async (tx) => {
    const due = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.status, 'queued'), lte(jobs.runAt, new Date())))
      .orderBy(jobs.runAt)
      .limit(batch)
      .for('update', { skipLocked: true });
    if (due.length === 0) return [];
    return tx
      .update(jobs)
      .set({ status: 'running', lockedAt: new Date(), attempts: sql`${jobs.attempts} + 1` })
      .where(sql`${jobs.id} in ${due.map((d) => d.id)}`)
      .returning();
  });
}

export interface Worker {
  /** Processes every due job once. Returns how many ran. Exposed for tests and cron-style runs. */
  drain(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

export function createWorker(
  db: Db,
  handlers: Record<string, JobHandler>,
  opts: { pollMs?: number; batch?: number; log?: { info: (o: object, m: string) => void; error: (o: object, m: string) => void } } = {},
): Worker {
  const { pollMs = 1000, batch = 10 } = opts;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = true;

  async function runOne(job: typeof jobs.$inferSelect) {
    const handler = handlers[job.type];
    try {
      if (!handler) throw new Error(`No handler for job type "${job.type}"`);
      await handler(job.payload, { db, attempt: job.attempts });
      await db.update(jobs).set({ status: 'done', lockedAt: null, lastError: null }).where(eq(jobs.id, job.id));
      opts.log?.info({ jobId: job.id, type: job.type }, 'job done');
    } catch (err) {
      const dead = job.attempts >= job.maxAttempts;
      await db
        .update(jobs)
        .set({
          status: dead ? 'dead' : 'queued',
          lockedAt: null,
          lastError: err instanceof Error ? err.message : String(err),
          runAt: new Date(Date.now() + backoffMs(job.attempts)),
        })
        .where(eq(jobs.id, job.id));
      opts.log?.error({ jobId: job.id, type: job.type, attempt: job.attempts, dead, err }, 'job failed');
    }
  }

  async function drain() {
    let total = 0;
    for (;;) {
      const claimed = await claim(db, batch);
      if (claimed.length === 0) return total;
      await Promise.all(claimed.map(runOne));
      total += claimed.length;
    }
  }

  const tick = () => {
    running = drain()
      .catch((err) => opts.log?.error({ err }, 'worker tick failed'))
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, pollMs);
      });
  };

  return {
    drain,
    start() {
      if (!stopped) return;
      stopped = false;
      tick();
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
