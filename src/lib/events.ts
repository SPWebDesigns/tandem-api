import { EventEmitter } from 'node:events';

export type TaskEvent =
  | { type: 'task.created' | 'task.updated'; orgId: string; task: Record<string, unknown> }
  | { type: 'task.deleted'; orgId: string; taskId: string };

/**
 * Per-organization pub/sub for realtime updates. In-process today; the
 * interface is all the WebSocket layer depends on, so it can be swapped for
 * Postgres LISTEN/NOTIFY or Redis when running several API instances.
 */
export interface EventBus {
  publish(event: TaskEvent): void;
  subscribe(orgId: string, listener: (event: TaskEvent) => void): () => void;
}

export function createEventBus(): EventBus {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  return {
    publish: (event) => emitter.emit(event.orgId, event),
    subscribe(orgId, listener) {
      emitter.on(orgId, listener);
      return () => emitter.off(orgId, listener);
    },
  };
}
