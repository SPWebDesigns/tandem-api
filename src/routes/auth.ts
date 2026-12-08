import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { and, eq, isNull } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { refreshTokens, users } from '../db/schema.js';
import { DUMMY_HASH, hashPassword, randomToken, sha256, verifyPassword } from '../lib/crypto.js';
import { conflict, unauthorized } from '../lib/errors.js';

const credentials = z.object({
  email: z.email().transform((e) => e.toLowerCase()),
  password: z.string().min(10, 'Use at least 10 characters').max(200),
});
const userOut = z.object({ id: z.uuid(), email: z.string(), name: z.string() });
const tokensOut = z.object({ accessToken: z.string(), refreshToken: z.string(), user: userOut });

export const authRoutes: FastifyPluginAsyncZod<{ refreshTtlDays: number }> = async (app, opts) => {
  const ttlMs = opts.refreshTtlDays * 24 * 60 * 60 * 1000;

  async function issueTokens(db: Db, user: { id: string; email: string; name: string }, family: string = randomUUID()) {
    const refreshToken = randomToken();
    await db.insert(refreshTokens).values({
      userId: user.id,
      family,
      tokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + ttlMs),
    });
    return {
      accessToken: app.jwt.sign({ sub: user.id, email: user.email }),
      refreshToken,
      user: { id: user.id, email: user.email, name: user.name },
    };
  }

  // Tighter limit on credential endpoints to slow down brute force.
  const strict = { rateLimit: { max: 10, timeWindow: '1 minute' } };

  app.post(
    '/register',
    {
      config: strict,
      schema: {
        tags: ['auth'],
        body: credentials.extend({ name: z.string().trim().min(1).max(100) }),
        response: { 201: tokensOut },
      },
    },
    async (req, reply) => {
      const { email, password, name } = req.body;
      const [existing] = await app.db.select({ id: users.id }).from(users).where(eq(users.email, email));
      if (existing) throw conflict('An account with that email already exists');
      const [user] = await app.db
        .insert(users)
        .values({ email, name, passwordHash: await hashPassword(password) })
        .returning();
      return reply.code(201).send(await issueTokens(app.db, user!));
    },
  );

  app.post(
    '/login',
    { config: strict, schema: { tags: ['auth'], body: credentials, response: { 200: tokensOut } } },
    async (req) => {
      const [user] = await app.db.select().from(users).where(eq(users.email, req.body.email));
      const ok = await verifyPassword(req.body.password, user?.passwordHash ?? DUMMY_HASH);
      if (!user || !ok) throw unauthorized('Invalid email or password');
      return issueTokens(app.db, user);
    },
  );

  app.post(
    '/refresh',
    {
      config: strict,
      schema: {
        tags: ['auth'],
        description: 'Rotates the refresh token. Reusing an old token revokes the whole session family.',
        body: z.object({ refreshToken: z.string().min(20) }),
        response: { 200: tokensOut },
      },
    },
    async (req) => {
      const hash = sha256(req.body.refreshToken);
      const result = await app.db.transaction(async (tx) => {
        const [token] = await tx
          .select()
          .from(refreshTokens)
          .where(eq(refreshTokens.tokenHash, hash))
          .for('update');
        if (!token || token.expiresAt < new Date()) return { kind: 'invalid' as const };
        if (token.revokedAt) return { kind: 'reused' as const, family: token.family };

        await tx.update(refreshTokens).set({ revokedAt: new Date() }).where(eq(refreshTokens.id, token.id));
        const [user] = await tx.select().from(users).where(eq(users.id, token.userId));
        return { kind: 'ok' as const, tokens: await issueTokens(tx as unknown as Db, user!, token.family) };
      });

      if (result.kind === 'ok') return result.tokens;
      if (result.kind === 'reused') {
        // A rotated-out token came back: assume theft and end every session in this family.
        // Committed on its own, so the revocation survives the error response below.
        await app.db
          .update(refreshTokens)
          .set({ revokedAt: new Date() })
          .where(and(eq(refreshTokens.family, result.family), isNull(refreshTokens.revokedAt)));
        throw unauthorized('Refresh token reuse detected; please sign in again');
      }
      throw unauthorized('Invalid refresh token');
    },
  );

  app.post(
    '/logout',
    { schema: { tags: ['auth'], body: z.object({ refreshToken: z.string() }), response: { 204: z.null() } } },
    async (req, reply) => {
      await app.db
        .update(refreshTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(refreshTokens.tokenHash, sha256(req.body.refreshToken)), isNull(refreshTokens.revokedAt)));
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/me',
    { onRequest: app.authenticate, schema: { tags: ['auth'], security: [{ bearer: [] }], response: { 200: userOut } } },
    async (req) => {
      const [user] = await app.db.select().from(users).where(eq(users.id, req.user.sub));
      if (!user) throw unauthorized();
      return user;
    },
  );
};
