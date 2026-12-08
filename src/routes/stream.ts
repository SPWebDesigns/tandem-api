import type { FastifyPluginAsync } from 'fastify';

/**
 * Realtime feed of task changes for one organization.
 * Connect with `GET /orgs/:orgId/stream?token=<access token>` (WebSocket).
 * Auth and tenant checks run on the HTTP upgrade, before the socket opens.
 */
export const streamRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/:orgId/stream',
    {
      websocket: true,
      onRequest: app.authenticate,
      preHandler: app.requireOrg('member'),
      schema: { hide: true },
    },
    (socket, req) => {
      const { orgId } = req.membership!;
      socket.send(JSON.stringify({ type: 'ready', orgId }));

      const unsubscribe = app.events.subscribe(orgId, (event) => {
        if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
      });

      // Heartbeat so idle proxies don't drop the connection; dead peers get cleaned up.
      let alive = true;
      socket.on('pong', () => (alive = true));
      const heartbeat = setInterval(() => {
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, 30_000);

      socket.on('close', () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
    },
  );
};
