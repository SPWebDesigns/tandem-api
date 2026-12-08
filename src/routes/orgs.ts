import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { memberships, organizations, role, users } from '../db/schema.js';
import { conflict, forbidden, notFound } from '../lib/errors.js';
import { hasRole } from '../plugins/auth.js';

const orgOut = z.object({ id: z.uuid(), name: z.string(), slug: z.string(), role: z.enum(role.enumValues) });
const memberOut = z.object({ userId: z.uuid(), name: z.string(), email: z.string(), role: z.enum(role.enumValues) });
const orgParams = z.object({ orgId: z.uuid() });

const slugify = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'org';

export const orgRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', app.authenticate);
  const security = [{ bearer: [] }];

  app.post(
    '/',
    {
      schema: {
        tags: ['organizations'],
        security,
        body: z.object({ name: z.string().trim().min(2).max(80) }),
        response: { 201: orgOut },
      },
    },
    async (req, reply) => {
      const org = await app.db.transaction(async (tx) => {
        const base = slugify(req.body.name);
        const taken = await tx.select({ slug: organizations.slug }).from(organizations).where(eq(organizations.slug, base));
        const slug = taken.length ? `${base}-${Math.random().toString(36).slice(2, 6)}` : base;
        const [created] = await tx.insert(organizations).values({ name: req.body.name, slug }).returning();
        await tx.insert(memberships).values({ orgId: created!.id, userId: req.user.sub, role: 'owner' });
        return created!;
      });
      return reply.code(201).send({ ...org, role: 'owner' as const });
    },
  );

  app.get('/', { schema: { tags: ['organizations'], security, response: { 200: z.array(orgOut) } } }, async (req) =>
    app.db
      .select({ id: organizations.id, name: organizations.name, slug: organizations.slug, role: memberships.role })
      .from(memberships)
      .innerJoin(organizations, eq(organizations.id, memberships.orgId))
      .where(eq(memberships.userId, req.user.sub))
      .orderBy(organizations.name),
  );

  app.get(
    '/:orgId/members',
    {
      preHandler: app.requireOrg('member'),
      schema: { tags: ['organizations'], security, params: orgParams, response: { 200: z.array(memberOut) } },
    },
    async (req) =>
      app.db
        .select({ userId: users.id, name: users.name, email: users.email, role: memberships.role })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(memberships.orgId, req.params.orgId))
        .orderBy(users.name),
  );

  app.post(
    '/:orgId/members',
    {
      preHandler: app.requireOrg('admin'),
      schema: {
        tags: ['organizations'],
        security,
        description: 'Adds an existing user to the organization. Admins can add members; only owners can add admins or owners.',
        params: orgParams,
        body: z.object({ email: z.email().transform((e) => e.toLowerCase()), role: z.enum(role.enumValues).default('member') }),
        response: { 201: memberOut },
      },
    },
    async (req, reply) => {
      if (req.body.role !== 'member' && !hasRole(req.membership!.role, 'owner')) {
        throw forbidden('Only owners can grant admin or owner roles');
      }
      const [user] = await app.db.select().from(users).where(eq(users.email, req.body.email));
      if (!user) throw notFound('User');
      const [existing] = await app.db
        .select()
        .from(memberships)
        .where(and(eq(memberships.orgId, req.params.orgId), eq(memberships.userId, user.id)));
      if (existing) throw conflict('That user is already a member');
      await app.db.insert(memberships).values({ orgId: req.params.orgId, userId: user.id, role: req.body.role });
      return reply.code(201).send({ userId: user.id, name: user.name, email: user.email, role: req.body.role });
    },
  );
};
