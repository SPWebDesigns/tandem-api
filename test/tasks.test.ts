import { eq } from 'drizzle-orm';
import { createOrg, createProject, createTestApp, signUp, type TestApp } from './helpers.js';
import type { Database } from '../src/db/client.js';
import { jobs, notifications } from '../src/db/schema.js';
import { createWorker } from '../src/jobs/queue.js';
import { handlers, JOB } from '../src/jobs/handlers.js';

let app: TestApp;
let database: Database;
let owner: Awaited<ReturnType<typeof signUp>>;
let teammate: Awaited<ReturnType<typeof signUp>>;
let orgId: string;
let projectId: string;

beforeAll(async () => {
  ({ app, database } = await createTestApp());
  owner = await signUp(app, 'Owner');
  teammate = await signUp(app, 'Teammate');
  orgId = (await createOrg(app, owner.auth)).id;
  projectId = (await createProject(app, owner.auth, orgId)).id;
  await app.inject({ method: 'POST', url: `/orgs/${orgId}/members`, headers: owner.auth, payload: { email: teammate.email } });
});
afterAll(async () => {
  await app.close();
  await database.close();
});

const tasksUrl = () => `/orgs/${orgId}/projects/${projectId}/tasks`;

describe('tasks', () => {
  it('creates, updates and records activity', async () => {
    const created = await app.inject({
      method: 'POST',
      url: tasksUrl(),
      headers: owner.auth,
      payload: { title: 'Write launch post', priority: 'high' },
    });
    expect(created.statusCode).toBe(201);
    const task = created.json();
    expect(task).toMatchObject({ title: 'Write launch post', status: 'todo', priority: 'high', assigneeId: null });

    const updated = await app.inject({
      method: 'PATCH',
      url: `/orgs/${orgId}/tasks/${task.id}`,
      headers: teammate.auth,
      payload: { status: 'in_progress' },
    });
    expect(updated.json().status).toBe('in_progress');

    const log = await app.inject({ method: 'GET', url: `/orgs/${orgId}/tasks/${task.id}/activity`, headers: owner.auth });
    expect(log.json().map((a: { type: string }) => a.type)).toEqual(['task.created', 'task.updated']);
    expect(log.json()[1]).toMatchObject({
      actor: { name: 'Teammate' },
      data: { status: { from: 'todo', to: 'in_progress' } },
    });
  });

  it('rejects assignees outside the organization', async () => {
    const outsider = await signUp(app, 'Outsider');
    const res = await app.inject({
      method: 'POST',
      url: tasksUrl(),
      headers: owner.auth,
      payload: { title: 'x', assigneeId: outsider.user.id },
    });
    expect(res.statusCode).toBe(422);
  });

  it('paginates with a stable keyset cursor and filters', async () => {
    for (let i = 0; i < 7; i++) {
      await app.inject({ method: 'POST', url: tasksUrl(), headers: owner.auth, payload: { title: `Bulk ${i}`, assigneeId: i % 2 ? teammate.user.id : null } });
    }
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `?limit=3${cursor ? `&cursor=${cursor}` : ''}`;
      const page = (await app.inject({ method: 'GET', url: tasksUrl() + qs, headers: owner.auth })).json();
      for (const t of page.items) seen.add(t.id);
      cursor = page.nextCursor;
      pages++;
    } while (cursor);
    expect(seen.size).toBe(8); // 7 bulk + 1 from the first test, no duplicates
    expect(pages).toBe(3);

    const mine = await app.inject({ method: 'GET', url: `${tasksUrl()}?assigneeId=me`, headers: teammate.auth });
    expect(mine.json().items).toHaveLength(3);

    const bad = await app.inject({ method: 'GET', url: `${tasksUrl()}?cursor=garbage`, headers: owner.auth });
    expect(bad.statusCode).toBe(400);
  });

  it('queues notification jobs in the same transaction and processes them', async () => {
    const dueAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const task = (
      await app.inject({
        method: 'POST',
        url: tasksUrl(),
        headers: owner.auth,
        payload: { title: 'Ship v2', assigneeId: teammate.user.id, dueAt },
      })
    ).json();

    const queued = await database.db.select().from(jobs).where(eq(jobs.status, 'queued'));
    expect(queued.map((j) => j.type)).toEqual(expect.arrayContaining([JOB.taskAssigned, JOB.dueReminder]));

    const processed = await createWorker(database.db, handlers).drain();
    expect(processed).toBeGreaterThanOrEqual(2);

    const inbox = await database.db.select().from(notifications).where(eq(notifications.userId, teammate.user.id));
    expect(inbox.map((n) => n.subject)).toEqual(
      expect.arrayContaining([`You were assigned “Ship v2”`, `“Ship v2” is due soon`]),
    );
    expect(task.id).toBeDefined();
  });

  it('deletes tasks', async () => {
    const task = (await app.inject({ method: 'POST', url: tasksUrl(), headers: owner.auth, payload: { title: 'Temp' } })).json();
    expect((await app.inject({ method: 'DELETE', url: `/orgs/${orgId}/tasks/${task.id}`, headers: owner.auth })).statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `/orgs/${orgId}/tasks/${task.id}`, headers: owner.auth })).statusCode).toBe(404);
  });
});
