import fp from 'fastify-plugin';
import jwt from '@fastify/jwt';
import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { memberships, type Role } from '../db/schema.js';
import { forbidden, notFound, unauthorized } from '../lib/errors.js';

export interface AccessTokenPayload {
  sub: string;
  email: string;
}

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: AccessTokenPayload;
    user: AccessTokenPayload;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    /** preHandler: requires a valid access token. */
    authenticate: (req: FastifyRequest) => Promise<void>;
    /** preHandler factory: requires membership in `:orgId` with at least `minRole`. */
    requireOrg: (minRole?: Role) => (req: FastifyRequest) => Promise<void>;
  }
  interface FastifyRequest {
    membership?: { orgId: string; role: Role };
  }
}

const RANK: Record<Role, number> = { member: 0, admin: 1, owner: 2 };

export const hasRole = (actual: Role, required: Role) => RANK[actual] >= RANK[required];

export default fp(
  async (app, opts: { secret: string; accessTtl: string }) => {
    await app.register(jwt, { secret: opts.secret, sign: { expiresIn: opts.accessTtl } });

    app.decorate('authenticate', async (req: FastifyRequest) => {
      try {
        // Browsers can't set headers on WebSocket upgrades, so the stream accepts ?token= too.
        const queryToken = (req.query as { token?: string } | undefined)?.token;
        if (queryToken && !req.headers.authorization) req.headers.authorization = `Bearer ${queryToken}`;
        await req.jwtVerify();
      } catch {
        throw unauthorized('Invalid or expired access token');
      }
    });

    app.decorate('requireOrg', (minRole: Role = 'member') => async (req: FastifyRequest) => {
      const { orgId } = req.params as { orgId?: string };
      if (!orgId) throw notFound('Organization');
      const [m] = await app.db
        .select({ role: memberships.role })
        .from(memberships)
        .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, req.user.sub)));
      // Non-members get 404, not 403: don't reveal that another tenant's org exists.
      if (!m) throw notFound('Organization');
      if (!hasRole(m.role, minRole)) throw forbidden(`Requires ${minRole} role`);
      req.membership = { orgId, role: m.role };
    });
  },
  { name: 'auth', dependencies: ['db'] },
);
