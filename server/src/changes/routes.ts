import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppRegistryService } from '../apps/service.js';
import { assertAppAccess } from '../auth/middleware.js';
import type { DbClient } from '../db/client.js';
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

    const res = await db.query<{
      seq: string;
      app_slug: string;
      owner_id: string;
      entity_type: 'record' | 'file';
      collection_or_path: string;
      entity_id: string;
      op: ChangeEvent['op'];
      version: string;
      payload: Record<string, unknown>;
      created_at: string;
    }>(
      `SELECT seq::text, app_slug, owner_id, entity_type, collection_or_path, entity_id,
              op, version::text, payload, created_at
       FROM stockez_core.change_events
       WHERE app_slug = $1 AND owner_id = $2 AND seq > $3
       ORDER BY seq ASC
       LIMIT $4`,
      [appSlug, request.auth!.userId, since, limit],
    );

    const events: ChangeEvent[] = res.rows.map((r) => ({
      seq: Number(r.seq),
      appSlug: r.app_slug,
      ownerId: r.owner_id,
      entityType: r.entity_type,
      collectionOrPath: r.collection_or_path,
      entityId: r.entity_id,
      op: r.op,
      version: Number(r.version),
      payload: r.payload,
      createdAt: r.created_at,
    }));
    const nextCursor = events.length > 0 ? events[events.length - 1].seq : since;

    return reply.send({ events, nextCursor, hasMore: events.length === limit });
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
      const backlog = await db.query<{
        seq: string;
        app_slug: string;
        owner_id: string;
        entity_type: 'record' | 'file';
        collection_or_path: string;
        entity_id: string;
        op: ChangeEvent['op'];
        version: string;
        payload: Record<string, unknown>;
        created_at: string;
      }>(
        `SELECT seq::text, app_slug, owner_id, entity_type, collection_or_path, entity_id,
                op, version::text, payload, created_at
         FROM stockez_core.change_events
         WHERE app_slug = $1 AND owner_id = $2 AND seq > $3
         ORDER BY seq ASC
         LIMIT 500`,
        [appSlug, request.auth!.userId, since],
      );
      for (const r of backlog.rows) {
        writeEvent({
          seq: Number(r.seq),
          appSlug: r.app_slug,
          ownerId: r.owner_id,
          entityType: r.entity_type,
          collectionOrPath: r.collection_or_path,
          entityId: r.entity_id,
          op: r.op,
          version: Number(r.version),
          payload: r.payload,
          createdAt: r.created_at,
        });
      }
    }

    reply.raw.write(': connected\n\n');
    const unsubscribe = hub.subscribe(appSlug, request.auth!.userId, writeEvent);
    const heartbeat = setInterval(() => {
      reply.raw.write(': ping\n\n');
    }, 25_000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    return reply;
  });
}
