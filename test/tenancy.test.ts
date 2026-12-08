import { createOrg, createProject, createTestApp, signUp, type TestApp } from './helpers.js';
import type { Database } from '../src/db/client.js';

let app: TestApp;
let database: Database;
beforeAll(async () => ({ app, database } = await createTestApp()));
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('multi-tenancy and roles', () => {
  it('makes the creator owner and lists only my orgs', async () => {
    const ana = await signUp(app, 'Ana');
    const bob = await signUp(app, 'Bob');
    const org = await createOrg(app, ana.auth, 'Café Martínez');
    expect(org.slug).toBe('cafe-martinez');

    const mine = await app.inject({ method: 'GET', url: '/orgs', headers: ana.auth });
    expect(mine.json()).toEqual([expect.objectContaining({ id: org.id, role: 'owner' })]);
    expect((await app.inject({ method: 'GET', url: '/orgs', headers: bob.auth })).json()).toEqual([]);
  });

  it('hides other tenants’ data behind 404s', async () => {
    const ana = await signUp(app, 'Ana');
    const eve = await signUp(app, 'Eve');
    const org = await createOrg(app, ana.auth);
    const project = await createProject(app, ana.auth, org.id);
    const task = (
      await app.inject({ method: 'POST', url: `/orgs/${org.id}/projects/${project.id}/tasks`, headers: ana.auth, payload: { title: 'Secret' } })
    ).json();

    for (const [method, url] of [
      ['GET', `/orgs/${org.id}/projects`],
      ['GET', `/orgs/${org.id}/projects/${project.id}/tasks`],
      ['PATCH', `/orgs/${org.id}/tasks/${task.id}`],
      ['DELETE', `/orgs/${org.id}/tasks/${task.id}`],
    ] as const) {
      const res = await app.inject({ method, url, headers: eve.auth, payload: method === 'PATCH' ? { title: 'pwned' } : undefined });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('cannot reach a task through another org the attacker owns', async () => {
    const ana = await signUp(app, 'Ana');
    const eve = await signUp(app, 'Eve');
    const anaOrg = await createOrg(app, ana.auth);
    const project = await createProject(app, ana.auth, anaOrg.id);
    const task = (
      await app.inject({ method: 'POST', url: `/orgs/${anaOrg.id}/projects/${project.id}/tasks`, headers: ana.auth, payload: { title: 'Mine' } })
    ).json();

    const eveOrg = await createOrg(app, eve.auth, 'Evil Corp');
    const res = await app.inject({ method: 'PATCH', url: `/orgs/${eveOrg.id}/tasks/${task.id}`, headers: eve.auth, payload: { title: 'pwned' } });
    expect(res.statusCode).toBe(404);
  });

  it('enforces role hierarchy for member management and projects', async () => {
    const owner = await signUp(app, 'Owner');
    const admin = await signUp(app, 'Admin');
    const member = await signUp(app, 'Member');
    const newbie = await signUp(app, 'Newbie');
    const org = await createOrg(app, owner.auth);
    const add = (auth: Record<string, string>, email: string, role: string) =>
      app.inject({ method: 'POST', url: `/orgs/${org.id}/members`, headers: auth, payload: { email, role } });

    expect((await add(owner.auth, admin.email, 'admin')).statusCode).toBe(201);
    expect((await add(admin.auth, member.email, 'member')).statusCode).toBe(201);
    expect((await add(admin.auth, newbie.email, 'admin')).statusCode).toBe(403); // only owners grant admin
    expect((await add(member.auth, newbie.email, 'member')).statusCode).toBe(403);
    expect((await add(owner.auth, member.email, 'member')).statusCode).toBe(409);

    const project = await app.inject({ method: 'POST', url: `/orgs/${org.id}/projects`, headers: member.auth, payload: { name: 'Nope' } });
    expect(project.statusCode).toBe(403);

    const members = await app.inject({ method: 'GET', url: `/orgs/${org.id}/members`, headers: member.auth });
    expect(members.json()).toHaveLength(3);
  });
});
