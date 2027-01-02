import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppRegistryService } from '../apps/service.js';
import { assertAppAccess } from '../auth/middleware.js';
import type { DbClient } from '../db/client.js';
import { filterLiveEvent, readVisibleChanges } from '../shares/feed.js';
import type { ChangeEvent, ChangeHub } from './hub.js';

export function registerChangeRoutes(
  app: FastifyInstance,
  db: DbClient,
  apps: AppRegistryService,
  hub: ChangeHub,
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  app.get('/v1/apps/:appSlug/changes', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug } = request.params as { appSlug: string };
    const q = request.query as { since?: string; limit?: string };
    const check = assertAppAccess(request.auth!, appSlug, 'data:read');
    if (!check.ok) {
      return reply.code(check.statusCode).send({ error: 'FORBIDDEN', message: check.message });
    }
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) {
      return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });
    }

    const since = Math.max(0, Number.parseInt(q.since ?? '0', 10) || 0);
    const limit = Math.min(500, Math.max(1, Number.parseInt(q.limit ?? '200', 10) || 200));

    // Événements de l'utilisateur + événements des espaces actuellement partagés avec lui.
    return reply.send(await readVisibleChanges(db, request.auth!, appSlug, since, limit));
  });

  app.get('/v1/apps/:appSlug/changes/stream', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug } = request.params as { appSlug: string };
    const q = request.query as { since?: string };
    const check = assertAppAccess(request.auth!, appSlug, 'data:read');
    if (!check.ok) {
      return reply.code(check.statusCode).send({ error: 'FORBIDDEN', message: check.message });
    }
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) {
      return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });
    }

    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });

    const writeEvent = (event: ChangeEvent) => {
      reply.raw.write(`id: ${event.seq}\nevent: change\ndata: ${JSON.stringify(event)}\n\n`);
    };

    // Rattrapage initial si `since` est fourni
    const since = Math.max(0, Number.parseInt(q.since ?? '0', 10) || 0);
    if (q.since !== undefined) {
      const backlog = await readVisibleChanges(db, request.auth!, appSlug, since, 500);
      for (const ev of backlog.events) writeEvent(ev);
    }

    reply.raw.write(': connected\n\n');
    const auth = request.auth!;
    let closed = false;
    // Revérification à chaque événement : un membre révoqué ne reçoit plus rien,
    // et un jeton restreint à un préfixe ne voit pas les fichiers hors préfixe.
    const unsubscribe = hub.subscribe(appSlug, auth.userId, (event) => {
      void filterLiveEvent(db, auth, event)
        .then((visible) => {
          if (visible && !closed) writeEvent(visible);
        })
        .catch(() => undefined);
    });
    const heartbeat = setInterval(() => {
      reply.raw.write(': ping\n\n');
    }, 25_000);

    request.raw.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    });

    return reply;
  });
}
