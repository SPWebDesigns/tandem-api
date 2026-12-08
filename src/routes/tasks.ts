import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { and, desc, eq, lt, or, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { activity, memberships, projects, taskPriority, tasks, taskStatus, users } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { enqueue } from '../jobs/queue.js';
import { JOB } from '../jobs/handlers.js';

const projectOut = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  createdAt: z.date(),
});

const taskOut = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  title: z.string(),
  description: z.string().nullable(),
  status: z.enum(taskStatus.enumValues),
  priority: z.enum(taskPriority.enumValues),
  assigneeId: z.uuid().nullable(),
  dueAt: z.date().nullable(),
  createdBy: z.uuid(),
  createdAt: z.date(),
  updatedAt: z.date(),
});
type TaskOut = z.infer<typeof taskOut>;

const taskInput = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000).nullish(),
  status: z.enum(taskStatus.enumValues).optional(),
  priority: z.enum(taskPriority.enumValues).optional(),
  assigneeId: z.uuid().nullish(),
  dueAt: z.coerce.date().nullish(),
});

const orgParams = z.object({ orgId: z.uuid() });
const projectParams = orgParams.extend({ projectId: z.uuid() });
const taskParams = orgParams.extend({ taskId: z.uuid() });

/** Opaque keyset cursor: stable under inserts, unlike OFFSET pagination. */
export const cursor = {
  encode: (t: { createdAt: Date; id: string }) =>
    Buffer.from(JSON.stringify([t.createdAt.toISOString(), t.id])).toString('base64url'),
  decode(value: string): { createdAt: Date; id: string } {
    try {
      const [at, id] = JSON.parse(Buffer.from(value, 'base64url').toString()) as [string, string];
      const createdAt = new Date(at);
      if (Number.isNaN(createdAt.getTime()) || typeof id !== 'string') throw new Error();
      return { createdAt, id };
    } catch {
      throw new HttpError(400, 'Invalid cursor', 'BAD_CURSOR');
    }
  },
};

const toJson = (t: TaskOut) => ({ ...t, dueAt: t.dueAt?.toISOString() ?? null, createdAt: t.createdAt.toISOString(), updatedAt: t.updatedAt.toISOString() });

export const taskRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('onRequest', app.authenticate);
  const security = [{ bearer: [] }];
  const member = app.requireOrg('member');
  const admin = app.requireOrg('admin');

  async function assertProject(orgId: string, projectId: string) {
    const [p] = await app.db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.orgId, orgId)));
    if (!p) throw notFound('Project');
  }

  async function assertAssignee(orgId: string, userId: string | null | undefined) {
    if (!userId) return;
    const [m] = await app.db
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.orgId, orgId), eq(memberships.userId, userId)));
    if (!m) throw new HttpError(422, 'Assignee must be a member of this organization', 'INVALID_ASSIGNEE');
  }

  async function afterAssignment(db: Db, task: TaskOut) {
    if (task.assigneeId) await enqueue(db, JOB.taskAssigned, { taskId: task.id });
    if (task.assigneeId && task.dueAt) {
      const remindAt = new Date(task.dueAt.getTime() - 24 * 60 * 60 * 1000);
      await enqueue(db, JOB.dueReminder, { taskId: task.id }, { runAt: remindAt, dedupeKey: `due:${task.id}` });
    }
  }

  // ---- Projects ----------------------------------------------------------

  app.get(
    '/:orgId/projects',
    { preHandler: member, schema: { tags: ['projects'], security, params: orgParams, response: { 200: z.array(projectOut) } } },
    async (req) =>
      app.db
        .select({ id: projects.id, name: projects.name, description: projects.description, createdAt: projects.createdAt })
        .from(projects)
        .where(eq(projects.orgId, req.params.orgId))
        .orderBy(projects.name),
  );

  app.post(
    '/:orgId/projects',
    {
      preHandler: admin,
      schema: {
        tags: ['projects'],
        security,
        params: orgParams,
        body: z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(2000).nullish() }),
        response: { 201: projectOut },
      },
    },
    async (req, reply) => {
      const [p] = await app.db
        .insert(projects)
        .values({ orgId: req.params.orgId, name: req.body.name, description: req.body.description ?? null })
        .returning();
      return reply.code(201).send(p!);
    },
  );

  app.delete(
    '/:orgId/projects/:projectId',
    { preHandler: admin, schema: { tags: ['projects'], security, params: projectParams, response: { 204: z.null() } } },
    async (req, reply) => {
      const deleted = await app.db
        .delete(projects)
        .where(and(eq(projects.id, req.params.projectId), eq(projects.orgId, req.params.orgId)))
        .returning({ id: projects.id });
      if (!deleted.length) throw notFound('Project');
      return reply.code(204).send(null);
    },
  );

  // ---- Tasks ---------------------------------------------------------------

  app.get(
    '/:orgId/projects/:projectId/tasks',
    {
      preHandler: member,
      schema: {
        tags: ['tasks'],
        security,
        description: 'Newest first, keyset-paginated. Pass `nextCursor` back as `cursor` for the next page.',
        params: projectParams,
        querystring: z.object({
          status: z.enum(taskStatus.enumValues).optional(),
          assigneeId: z.union([z.uuid(), z.literal('me')]).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(25),
          cursor: z.string().optional(),
        }),
        response: { 200: z.object({ items: z.array(taskOut), nextCursor: z.string().nullable() }) },
      },
    },
    async (req) => {
      const { orgId, projectId } = req.params;
      await assertProject(orgId, projectId);
      const { status, assigneeId, limit } = req.query;
      const where: SQL[] = [eq(tasks.orgId, orgId), eq(tasks.projectId, projectId)];
      if (status) where.push(eq(tasks.status, status));
      if (assigneeId) where.push(eq(tasks.assigneeId, assigneeId === 'me' ? req.user.sub : assigneeId));
      if (req.query.cursor) {
        const c = cursor.decode(req.query.cursor);
        where.push(or(lt(tasks.createdAt, c.createdAt), and(eq(tasks.createdAt, c.createdAt), lt(tasks.id, c.id)))!);
      }
      const rows = await app.db
        .select()
        .from(tasks)
        .where(and(...where))
        .orderBy(desc(tasks.createdAt), desc(tasks.id))
        .limit(limit + 1);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return { items, nextCursor: rows.length > limit && last ? cursor.encode(last) : null };
    },
  );

  app.post(
    '/:orgId/projects/:projectId/tasks',
    {
      preHandler: member,
      schema: { tags: ['tasks'], security, params: projectParams, body: taskInput, response: { 201: taskOut } },
    },
    async (req, reply) => {
      const { orgId, projectId } = req.params;
      await assertProject(orgId, projectId);
      await assertAssignee(orgId, req.body.assigneeId);

      // Task, activity and follow-up jobs commit together, or not at all.
      const task = await app.db.transaction(async (tx) => {
        const [t] = await tx
          .insert(tasks)
          .values({ ...req.body, orgId, projectId, createdBy: req.user.sub })
          .returning();
        await tx.insert(activity).values({ orgId, taskId: t!.id, actorId: req.user.sub, type: 'task.created', data: { title: t!.title } });
        await afterAssignment(tx as unknown as Db, t!);
        return t!;
      });
      app.events.publish({ type: 'task.created', orgId, task: toJson(task) });
      return reply.code(201).send(task);
    },
  );

  app.patch(
    '/:orgId/tasks/:taskId',
    {
      preHandler: member,
      schema: { tags: ['tasks'], security, params: taskParams, body: taskInput.partial(), response: { 200: taskOut } },
    },
    async (req) => {
      const { orgId, taskId } = req.params;
      await assertAssignee(orgId, req.body.assigneeId);
      const task = await app.db.transaction(async (tx) => {
        const [before] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.orgId, orgId)))
          .for('update');
        if (!before) throw notFound('Task');
        const [after] = await tx.update(tasks).set(req.body).where(eq(tasks.id, taskId)).returning();

        const changes = Object.fromEntries(
          Object.keys(req.body)
            .filter((k) => String(before[k as keyof typeof before]) !== String(after![k as keyof typeof after]))
            .map((k) => [k, { from: before[k as keyof typeof before], to: after![k as keyof typeof after] }]),
        );
        if (Object.keys(changes).length) {
          await tx.insert(activity).values({ orgId, taskId, actorId: req.user.sub, type: 'task.updated', data: changes });
        }
        if (changes.assigneeId || changes.dueAt) await afterAssignment(tx as unknown as Db, after!);
        return after!;
      });
      app.events.publish({ type: 'task.updated', orgId, task: toJson(task) });
      return task;
    },
  );

  app.delete(
    '/:orgId/tasks/:taskId',
    { preHandler: member, schema: { tags: ['tasks'], security, params: taskParams, response: { 204: z.null() } } },
    async (req, reply) => {
      const { orgId, taskId } = req.params;
      const deleted = await app.db
        .delete(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.orgId, orgId)))
        .returning({ id: tasks.id });
      if (!deleted.length) throw notFound('Task');
      app.events.publish({ type: 'task.deleted', orgId, taskId });
      return reply.code(204).send(null);
    },
  );

  app.get(
    '/:orgId/tasks/:taskId/activity',
    {
      preHandler: member,
      schema: {
        tags: ['tasks'],
        security,
        params: taskParams,
        response: {
          200: z.array(
            z.object({ id: z.uuid(), type: z.string(), actor: z.object({ id: z.uuid(), name: z.string() }), data: z.record(z.string(), z.unknown()), createdAt: z.date() }),
          ),
        },
      },
    },
    async (req) => {
      const { orgId, taskId } = req.params;
      const rows = await app.db
        .select({ id: activity.id, type: activity.type, data: activity.data, createdAt: activity.createdAt, actor: { id: users.id, name: users.name } })
        .from(activity)
        .innerJoin(users, eq(users.id, activity.actorId))
        .where(and(eq(activity.orgId, orgId), eq(activity.taskId, taskId)))
        .orderBy(activity.createdAt);
      if (!rows.length) throw notFound('Task');
      return rows;
    },
  );
};
