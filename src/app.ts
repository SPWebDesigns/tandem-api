import Fastify, { type FastifyServerOptions } from 'fastify';
import fp from 'fastify-plugin';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import websocket from '@fastify/websocket';
import apiReference from '@scalar/fastify-api-reference';
import {
  hasZodFastifySchemaValidationErrors,
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { sql } from 'drizzle-orm';
import type { Config } from './config.js';
import type { Db } from './db/client.js';
import { createEventBus, type EventBus } from './lib/events.js';
import { HttpError } from './lib/errors.js';
import authPlugin from './plugins/auth.js';
import { authRoutes } from './routes/auth.js';
import { orgRoutes } from './routes/orgs.js';
import { taskRoutes } from './routes/tasks.js';
import { streamRoutes } from './routes/stream.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    events: EventBus;
  }
}

export interface AppDeps {
  config: Config;
  db: Db;
  events?: EventBus;
  logger?: FastifyServerOptions['logger'];
}

/** Builds the app without listening, so tests can drive it with `inject()`. */
export async function buildApp({ config, db, events = createEventBus(), logger }: AppDeps) {
  const app = Fastify({
    logger: logger ?? { level: config.LOG_LEVEL },
    disableRequestLogging: config.NODE_ENV === 'test',
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(
    fp(async (instance) => {
      instance.decorate('db', db);
      instance.decorate('events', events);
    }, { name: 'db' }),
  );

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cors, { origin: config.CORS_ORIGIN === '*' ? true : config.CORS_ORIGIN.split(',') });
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    // req.ip can be undefined on synthetic (injected) WebSocket upgrades.
    keyGenerator: (req) => req.ip ?? 'unknown',
  });
  await app.register(websocket);
  await app.register(authPlugin, { secret: config.JWT_SECRET, accessTtl: config.ACCESS_TOKEN_TTL });

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tandem API',
        version: '1.0.0',
        description: 'Multi-tenant task management: organizations, projects, tasks, background jobs and realtime updates.',
      },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  await app.register(apiReference, { routePrefix: '/docs' });

  app.setErrorHandler((error, req, reply) => {
    const err = error as Error & { statusCode?: number; code?: string };
    if (hasZodFastifySchemaValidationErrors(err)) {
      return reply.code(400).send({
        error: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        issues: err.validation.map((v) => ({ path: v.instancePath.replace(/^\//, '').replaceAll('/', '.'), message: v.message })),
      });
    }
    if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    if (err.statusCode === 429) return reply.code(429).send({ error: 'RATE_LIMITED', message: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.code ?? 'ERROR', message: err.message });
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'INTERNAL', message: 'Something went wrong' });
  });

  app.get('/health', { schema: { tags: ['health'] }, config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await db.execute(sql`select 1`);
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'error' });
    }
  });

  await app.register(authRoutes, { prefix: '/auth', refreshTtlDays: config.REFRESH_TOKEN_TTL_DAYS });
  await app.register(orgRoutes, { prefix: '/orgs' });
  await app.register(taskRoutes, { prefix: '/orgs' });
  await app.register(streamRoutes, { prefix: '/orgs' });

  return app;
}
