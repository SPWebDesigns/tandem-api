import { createTestApp, signUp, type TestApp } from './helpers.js';
import type { Database } from '../src/db/client.js';

let app: TestApp;
let database: Database;
beforeAll(async () => ({ app, database } = await createTestApp()));
afterAll(async () => {
  await app.close();
  await database.close();
});

describe('auth', () => {
  it('registers, logs in and returns the current user', async () => {
    const { email, auth } = await signUp(app, 'Ana');
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: auth });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ email, name: 'Ana' });

    const login = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: 'correct-horse-battery' } });
    expect(login.statusCode).toBe(200);
    expect(login.json().accessToken).toEqual(expect.any(String));
  });

  it('normalizes email case and rejects duplicates', async () => {
    const { email } = await signUp(app, 'Dup');
    const res = await app.inject({
      method: 'POST',
      url: '/auth/register',
      payload: { email: email.toUpperCase(), password: 'another-long-password', name: 'Dup 2' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('returns the same error for unknown email and wrong password', async () => {
    const { email } = await signUp(app, 'Bruno');
    const wrong = await app.inject({ method: 'POST', url: '/auth/login', payload: { email, password: 'not-the-password' } });
    const unknown = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: 'nobody@example.com', password: 'not-the-password' } });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json().message).toBe(unknown.json().message);
  });

  it('validates input with field-level issues', async () => {
    const res = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'bad', password: 'short' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues.map((i: { path: string }) => i.path)).toEqual(expect.arrayContaining(['email', 'password', 'name']));
  });

  it('rejects requests without a valid token', async () => {
    expect((await app.inject({ method: 'GET', url: '/auth/me' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/auth/me', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const { refreshToken: first } = await signUp(app, 'Cata');

    const rotated = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: first } });
    expect(rotated.statusCode).toBe(200);
    const second = rotated.json().refreshToken as string;
    expect(second).not.toBe(first);

    // An attacker replays the old token: rejected, and the legitimate new one dies too.
    const replay = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: first } });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().message).toMatch(/reuse detected/);

    const afterTheft = await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken: second } });
    expect(afterTheft.statusCode).toBe(401);
  });

  it('logout revokes the refresh token', async () => {
    const { refreshToken } = await signUp(app, 'Dani');
    expect((await app.inject({ method: 'POST', url: '/auth/logout', payload: { refreshToken } })).statusCode).toBe(204);
    expect((await app.inject({ method: 'POST', url: '/auth/refresh', payload: { refreshToken } })).statusCode).toBe(401);
  });
});
