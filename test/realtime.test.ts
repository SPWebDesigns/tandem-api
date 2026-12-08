import type WebSocket from 'ws';
import { createOrg, createProject, createTestApp, signUp, type TestApp } from './helpers.js';
import type { Database } from '../src/db/client.js';

let app: TestApp;
let database: Database;
beforeAll(async () => ({ app, database } = await createTestApp()));
afterAll(async () => {
  await app.close();
  await database.close();
});

/** Collects messages from a socket and lets a test await the next one matching a predicate. */
function inbox(ws: WebSocket) {
  const messages: Record<string, unknown>[] = [];
  const waiters: { match: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }[] = [];
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
    messages.push(msg);
    for (const w of [...waiters]) if (w.match(msg)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(msg);
    }
  });
  return {
    messages,
    next: (match: (m: Record<string, unknown>) => boolean) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const existing = messages.find(match);
        if (existing) return resolve(existing);
        waiters.push({ match, resolve });
        setTimeout(() => reject(new Error('timed out waiting for message')), 3000);
      }),
  };
}

describe('realtime stream', () => {
  it('pushes task events to members of the organization only', async () => {
    const ana = await signUp(app, 'Ana');
    const eve = await signUp(app, 'Eve');
    const org = await createOrg(app, ana.auth);
    const otherOrg = await createOrg(app, eve.auth, 'Other');
    const project = await createProject(app, ana.auth, org.id);

    const anaSocket = await app.injectWS(`/orgs/${org.id}/stream?token=${ana.accessToken}`);
    const eveSocket = await app.injectWS(`/orgs/${otherOrg.id}/stream?token=${eve.accessToken}`);
    const anaInbox = inbox(anaSocket);
    const eveInbox = inbox(eveSocket);
    // The server subscribes before the upgrade completes, so events can be produced right away.

    const created = await app.inject({
      method: 'POST',
      url: `/orgs/${org.id}/projects/${project.id}/tasks`,
      headers: ana.auth,
      payload: { title: 'Realtime!' },
    });
    const event = await anaInbox.next((m) => m.type === 'task.created');
    expect(event).toMatchObject({ orgId: org.id, task: { id: created.json().id, title: 'Realtime!' } });

    await app.inject({ method: 'DELETE', url: `/orgs/${org.id}/tasks/${created.json().id}`, headers: ana.auth });
    await anaInbox.next((m) => m.type === 'task.deleted');

    expect(eveInbox.messages.filter((m) => m.type !== 'ready')).toEqual([]);
    anaSocket.terminate();
    eveSocket.terminate();
  });

  it('refuses the upgrade without a valid token or membership', async () => {
    const ana = await signUp(app, 'Ana');
    const eve = await signUp(app, 'Eve');
    const org = await createOrg(app, ana.auth);
    await expect(app.injectWS(`/orgs/${org.id}/stream`)).rejects.toThrow();
    await expect(app.injectWS(`/orgs/${org.id}/stream?token=${eve.accessToken}`)).rejects.toThrow();
  });
});
