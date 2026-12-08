import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { connect, type Database } from '../src/db/client.js';

export type TestApp = Awaited<ReturnType<typeof buildApp>>;

/** A full app on a fresh in-memory Postgres (PGlite) with real migrations. */
export async function createTestApp(): Promise<{ app: TestApp; database: Database }> {
  const config = loadConfig({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-that-is-definitely-long-enough',
    LOG_LEVEL: 'silent',
    RUN_WORKER: 'false',
    ...(process.env.DATABASE_URL ? { DATABASE_URL: process.env.DATABASE_URL } : {}),
  });
  const database = await connect({ url: config.DATABASE_URL, pgliteDir: 'memory://' });
  const app = await buildApp({ config, db: database.db, logger: process.env.TEST_LOG ? { level: 'error' } : false });
  await app.ready();
  return { app, database };
}

let counter = 0;
/** Registers a fresh user and returns their tokens plus an auth header helper. */
export async function signUp(app: TestApp, name = 'User') {
  const email = `${name.toLowerCase().replace(/\W/g, '')}.${Date.now()}.${counter++}@example.com`;
  const res = await app.inject({
    method: 'POST',
    url: '/auth/register',
    payload: { email, password: 'correct-horse-battery', name },
  });
  if (res.statusCode !== 201) throw new Error(`signup failed: ${res.body}`);
  const body = res.json() as { accessToken: string; refreshToken: string; user: { id: string; email: string } };
  return { ...body, email, auth: { authorization: `Bearer ${body.accessToken}` } };
}

export async function createOrg(app: TestApp, auth: Record<string, string>, name = 'Acme') {
  const res = await app.inject({ method: 'POST', url: '/orgs', headers: auth, payload: { name } });
  return res.json() as { id: string; slug: string };
}

export async function createProject(app: TestApp, auth: Record<string, string>, orgId: string, name = 'Launch') {
  const res = await app.inject({ method: 'POST', url: `/orgs/${orgId}/projects`, headers: auth, payload: { name } });
  return res.json() as { id: string };
}
