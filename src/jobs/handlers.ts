import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { notifications, tasks, users } from '../db/schema.js';
import type { JobHandler } from './queue.js';

export const JOB = {
  taskAssigned: 'notify.task_assigned',
  dueReminder: 'notify.task_due',
} as const;

const taskJob = z.object({ taskId: z.uuid() });

/**
 * Notification jobs write to an outbox table, which stands in for an email or
 * push provider. They re-read the task at run time so a reassigned or
 * completed task doesn't produce a stale notification.
 */
export const handlers: Record<string, JobHandler> = {
  async [JOB.taskAssigned](payload, { db }) {
    const { taskId } = taskJob.parse(payload);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    if (!task?.assigneeId) return;
    const [user] = await db.select().from(users).where(eq(users.id, task.assigneeId));
    if (!user) return;
    await db.insert(notifications).values({
      userId: user.id,
      kind: 'task_assigned',
      subject: `You were assigned “${task.title}”`,
      body: `Hi ${user.name}, “${task.title}” is now yours (priority: ${task.priority}).`,
    });
  },

  async [JOB.dueReminder](payload, { db }) {
    const { taskId } = taskJob.parse(payload);
    const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
    if (!task?.assigneeId || task.status === 'done' || !task.dueAt) return;
    await db.insert(notifications).values({
      userId: task.assigneeId,
      kind: 'task_due',
      subject: `“${task.title}” is due soon`,
      body: `Due ${task.dueAt.toISOString()}.`,
    });
  },
};
