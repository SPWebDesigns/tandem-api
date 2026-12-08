/** Standalone job worker: run as many replicas as needed; SKIP LOCKED keeps them from colliding. */
import pino from 'pino';
import { loadConfig } from './config.js';
import { connect } from './db/client.js';
import { handlers } from './jobs/handlers.js';
import { createWorker } from './jobs/queue.js';

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
const database = await connect({ url: config.DATABASE_URL, pgliteDir: config.PGLITE_DIR });
const worker = createWorker(database.db, handlers, { log });
worker.start();
log.info('worker started');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await worker.stop();
    await database.close();
    process.exit(0);
  });
}
