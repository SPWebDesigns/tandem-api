import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { connect } from './db/client.js';
import { handlers } from './jobs/handlers.js';
import { createWorker } from './jobs/queue.js';

const config = loadConfig();
const database = await connect({ url: config.DATABASE_URL, pgliteDir: config.PGLITE_DIR });
const app = await buildApp({ config, db: database.db });

const worker = createWorker(database.db, handlers, { log: app.log });
if (config.RUN_WORKER) worker.start();

// Graceful shutdown: stop taking requests, let in-flight jobs finish, close the pool.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    app.log.info({ signal }, 'shutting down');
    await app.close();
    await worker.stop();
    await database.close();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: config.HOST });
