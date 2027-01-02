import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppRegistryService } from '../apps/service.js';
import { assertAppAccess } from '../auth/middleware.js';
import type { ChangeHub } from '../changes/hub.js';
import type { DbClient } from '../db/client.js';

const COLLECTION_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

const upsertBody = z.object({
  data: z.record(z.unknown()),
  expectedVersion: z.number().int().min(0).optional(),
});

const patchBody = z.object({
  patch: z.record(z.unknown()),
  expectedVersion: z.number().int().min(1).optional(),
});

interface RecordRow {
  owner_id: string;
  collection: string;
  id: string;
  data: Record<string, unknown>;
  version: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  updated_by?: string | null;
}

function serializeRecord(r: RecordRow) {
  return {
    id: r.id,
    collection: r.collection,
    data: r.data,
    version: Number(r.version),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
    updatedBy: r.updated_by ?? r.owner_id,
  };
}

export function registerDataRoutes(
  app: FastifyInstance,
  db: DbClient,
  apps: AppRegistryService,
  hub: ChangeHub,
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  app.get('/v1/apps/:appSlug/data/:collection', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, collection } = request.params as { appSlug: string; collection: string };
    const q = request.query as {
      limit?: string;
      offset?: string;
      updatedAfter?: string;
      includeDeleted?: string;
      filter?: string;
    };

    const access = assertAppAccess(request.auth!, appSlug, 'data:read');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    if (!COLLECTION_RE.test(collection)) {
      return reply.code(400).send({ error: 'INVALID_COLLECTION', message: 'Nom de collection invalide' });
    }
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

    const limit = Math.min(500, Math.max(1, Number.parseInt(q.limit ?? '100', 10) || 100));
    const offset = Math.max(0, Number.parseInt(q.offset ?? '0', 10) || 0);
    const includeDeleted = q.includeDeleted === 'true';

    const where: string[] = ['owner_id = $1', 'collection = $2'];
    const params: unknown[] = [request.auth!.userId, collection];

    if (!includeDeleted) {
      where.push('deleted_at IS NULL');
    }
    if (q.updatedAfter) {
      params.push(q.updatedAfter);
      where.push(`updated_at > $${params.length}::timestamptz`);
    }
    if (q.filter) {
      let parsedFilter: unknown;
      try {
        parsedFilter = JSON.parse(q.filter);
      } catch {
        return reply
          .code(400)
          .send({ error: 'INVALID_FILTER', message: 'Le paramètre filter doit être un objet JSON' });
      }
      if (!parsedFilter || typeof parsedFilter !== 'object' || Array.isArray(parsedFilter)) {
        return reply
          .code(400)
          .send({ error: 'INVALID_FILTER', message: 'Le paramètre filter doit être un objet JSON' });
      }
      params.push(JSON.stringify(parsedFilter));
      where.push(`data @> $${params.length}::jsonb`);
    }

    params.push(limit, offset);
    const res = await db.query<RecordRow>(
      `SELECT owner_id, collection, id, data, version::text, created_at, updated_at, deleted_at, updated_by
       FROM "${appRow.schema_name}".records
       WHERE ${where.join(' AND ')}
       ORDER BY updated_at DESC, id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );

    return reply.send({
      items: res.rows.map(serializeRecord),
      limit,
      offset,
      hasMore: res.rows.length === limit,
    });
  });

  app.get('/v1/apps/:appSlug/data/:collection/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, collection, id } = request.params as { appSlug: string; collection: string; id: string };
    const access = assertAppAccess(request.auth!, appSlug, 'data:read');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    if (!COLLECTION_RE.test(collection)) {
      return reply.code(400).send({ error: 'INVALID_COLLECTION', message: 'Nom de collection invalide' });
    }
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

    const res = await db.query<RecordRow>(
      `SELECT owner_id, collection, id, data, version::text, created_at, updated_at, deleted_at, updated_by
       FROM "${appRow.schema_name}".records
       WHERE owner_id = $1 AND collection = $2 AND id = $3`,
      [request.auth!.userId, collection, id],
    );
    const row = res.rows[0];
    if (!row || row.deleted_at) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Enregistrement introuvable' });
    }
    return reply.send(serializeRecord(row));
  });

  app.put('/v1/apps/:appSlug/data/:collection/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, collection, id } = request.params as { appSlug: string; collection: string; id: string };
    const access = assertAppAccess(request.auth!, appSlug, 'data:write');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    if (!COLLECTION_RE.test(collection)) {
      return reply.code(400).send({ error: 'INVALID_COLLECTION', message: 'Nom de collection invalide' });
    }
    const parsed = upsertBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

    const userId = request.auth!.userId;
    const outcome = await db.transaction(async (tx) => {
      const currentRes = await tx.query<{ version: string; deleted_at: string | null }>(
        `SELECT version::text, deleted_at
         FROM "${appRow.schema_name}".records
         WHERE owner_id = $1 AND collection = $2 AND id = $3
         FOR UPDATE`,
        [userId, collection, id],
      );
      const current = currentRes.rows[0];
      const currentVersion = current ? Number(current.version) : 0;

      if (parsed.data.expectedVersion !== undefined && parsed.data.expectedVersion !== currentVersion) {
        return { conflict: true as const, currentVersion };
      }

      const nextVersion = currentVersion + 1;
      const saved = await tx.query<RecordRow>(
        `INSERT INTO "${appRow.schema_name}".records (owner_id, collection, id, data, version, deleted_at, updated_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, NULL, $1)
         ON CONFLICT (owner_id, collection, id)
         DO UPDATE SET data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now(), deleted_at = NULL,
                       updated_by = EXCLUDED.updated_by
         RETURNING owner_id, collection, id, data, version::text, created_at, updated_at, deleted_at, updated_by`,
        [userId, collection, id, JSON.stringify(parsed.data.data), nextVersion],
      );

      await hub.recordAndPublish(tx, {
        appSlug,
        ownerId: userId,
        entityType: 'record',
        collectionOrPath: collection,
        entityId: id,
        op: 'upsert',
        version: nextVersion,
        payload: { updatedAt: saved.rows[0].updated_at, updatedBy: userId },
      });

      return { conflict: false as const, row: saved.rows[0], created: !current };
    });

    if (outcome.conflict) {
      return reply.code(409).send({
        error: 'VERSION_CONFLICT',
        message: 'Conflit de version sur cet enregistrement',
        currentVersion: outcome.currentVersion,
      });
    }
    return reply.code(outcome.created ? 201 : 200).send(serializeRecord(outcome.row));
  });

  app.patch('/v1/apps/:appSlug/data/:collection/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, collection, id } = request.params as { appSlug: string; collection: string; id: string };
    const access = assertAppAccess(request.auth!, appSlug, 'data:write');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    if (!COLLECTION_RE.test(collection)) {
      return reply.code(400).send({ error: 'INVALID_COLLECTION', message: 'Nom de collection invalide' });
    }
    const parsed = patchBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

    const userId = request.auth!.userId;
    const outcome = await db.transaction(async (tx) => {
      const currentRes = await tx.query<RecordRow>(
        `SELECT owner_id, collection, id, data, version::text, created_at, updated_at, deleted_at, updated_by
         FROM "${appRow.schema_name}".records
         WHERE owner_id = $1 AND collection = $2 AND id = $3
         FOR UPDATE`,
        [userId, collection, id],
      );
      const current = currentRes.rows[0];
      if (!current || current.deleted_at) {
        return { notFound: true as const };
      }
      const currentVersion = Number(current.version);
      if (parsed.data.expectedVersion !== undefined && parsed.data.expectedVersion !== currentVersion) {
        return { conflict: true as const, currentVersion };
      }
      const nextVersion = currentVersion + 1;
      const merged = { ...current.data, ...parsed.data.patch };
      const saved = await tx.query<RecordRow>(
        `UPDATE "${appRow.schema_name}".records
         SET data = $4::jsonb, version = $5, updated_at = now(), updated_by = $1
         WHERE owner_id = $1 AND collection = $2 AND id = $3
         RETURNING owner_id, collection, id, data, version::text, created_at, updated_at, deleted_at, updated_by`,
        [userId, collection, id, JSON.stringify(merged), nextVersion],
      );
      await hub.recordAndPublish(tx, {
        appSlug,
        ownerId: userId,
        entityType: 'record',
        collectionOrPath: collection,
        entityId: id,
        op: 'upsert',
        version: nextVersion,
        payload: { updatedAt: saved.rows[0].updated_at, updatedBy: userId },
      });
      return { row: saved.rows[0] };
    });

    if ('notFound' in outcome) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Enregistrement introuvable' });
    }
    if ('conflict' in outcome) {
      return reply.code(409).send({
        error: 'VERSION_CONFLICT',
        message: 'Conflit de version sur cet enregistrement',
        currentVersion: outcome.currentVersion,
      });
    }
    return reply.send(serializeRecord(outcome.row));
  });

  app.delete(
    '/v1/apps/:appSlug/data/:collection/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, collection, id } = request.params as {
        appSlug: string;
        collection: string;
        id: string;
      };
      const q = request.query as { expectedVersion?: string };
      const access = assertAppAccess(request.auth!, appSlug, 'data:write');
      if (!access.ok)
        return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
      if (!COLLECTION_RE.test(collection)) {
        return reply.code(400).send({ error: 'INVALID_COLLECTION', message: 'Nom de collection invalide' });
      }
      const appRow = await apps.getBySlug(appSlug);
      if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

      const expectedVersion =
        q.expectedVersion !== undefined ? Number.parseInt(q.expectedVersion, 10) : undefined;
      const userId = request.auth!.userId;

      const outcome = await db.transaction(async (tx) => {
        const currentRes = await tx.query<{ version: string; deleted_at: string | null }>(
          `SELECT version::text, deleted_at
         FROM "${appRow.schema_name}".records
         WHERE owner_id = $1 AND collection = $2 AND id = $3
         FOR UPDATE`,
          [userId, collection, id],
        );
        const current = currentRes.rows[0];
        if (!current || current.deleted_at) {
          return { notFound: true as const };
        }
        const currentVersion = Number(current.version);
        if (
          expectedVersion !== undefined &&
          !Number.isNaN(expectedVersion) &&
          expectedVersion !== currentVersion
        ) {
          return { conflict: true as const, currentVersion };
        }
        const nextVersion = currentVersion + 1;
        await tx.query(
          `UPDATE "${appRow.schema_name}".records
         SET deleted_at = now(), updated_at = now(), version = $4, updated_by = $1
         WHERE owner_id = $1 AND collection = $2 AND id = $3`,
          [userId, collection, id, nextVersion],
        );
        await hub.recordAndPublish(tx, {
          appSlug,
          ownerId: userId,
          entityType: 'record',
          collectionOrPath: collection,
          entityId: id,
          op: 'delete',
          version: nextVersion,
          payload: { updatedBy: userId },
        });
        return { ok: true as const, version: nextVersion };
      });

      if ('notFound' in outcome) {
        return reply.code(404).send({ error: 'NOT_FOUND', message: 'Enregistrement introuvable' });
      }
      if ('conflict' in outcome) {
        return reply.code(409).send({
          error: 'VERSION_CONFLICT',
          message: 'Conflit de version sur cet enregistrement',
          currentVersion: outcome.currentVersion,
        });
      }
      return reply.send({ deleted: true, version: outcome.version });
    },
  );
}
