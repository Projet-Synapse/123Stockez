import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppRegistryService } from '../apps/service.js';
import { assertAppAccess } from '../auth/middleware.js';
import type { ServerConfig } from '../config.js';
import { FileServiceError, type FileService } from './service.js';

const initUploadBody = z.object({
  path: z.string().min(1).max(512),
  contentType: z.string().max(150).optional(),
  totalSize: z.number().int().min(0),
  chunkSize: z
    .number()
    .int()
    .min(1024)
    .max(8 * 1024 * 1024)
    .default(4 * 1024 * 1024),
  expectedSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
  expectedVersion: z.number().int().min(0).optional(),
  deviceId: z.string().max(120).optional(),
});

const moveBody = z.object({
  newPath: z.string().min(1).max(512),
  expectedVersion: z.number().int().min(1).optional(),
});

export function registerFileRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  apps: AppRegistryService,
  files: FileService,
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  // Une session ouverte dans un espace partagé ne se poursuit que via les routes de cet espace,
  // qui revérifient le rôle et le périmètre à chaque appel.
  const rejectSpaceSession = async (appSlug: string, userId: string, uploadId: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(uploadId)) return;
    const info = await files.getUploadSessionInfo(appSlug, userId, uploadId).catch(() => null);
    if (info?.spaceId) {
      throw new FileServiceError(
        404,
        'UPLOAD_NOT_FOUND',
        'Cette session appartient à un espace partagé : utiliser /spaces/:spaceId/uploads',
      );
    }
  };

  const handleError = (err: unknown, reply: FastifyReply) => {
    if (err instanceof FileServiceError) {
      return reply.code(err.statusCode).send({ error: err.code, message: err.message, ...err.extra });
    }
    throw err;
  };

  app.get('/v1/apps/:appSlug/files', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug } = request.params as { appSlug: string };
    const q = request.query as { prefix?: string; includeTrashed?: string; limit?: string; offset?: string };
    const effectivePrefix = request.auth!.pathPrefix
      ? q.prefix && q.prefix.replace(/^\/+/, '').startsWith(request.auth!.pathPrefix.replace(/^\/+/, ''))
        ? q.prefix
        : request.auth!.pathPrefix
      : q.prefix;
    const access = assertAppAccess(request.auth!, appSlug, 'files:read', effectivePrefix ?? '');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

    const list = await files.list({
      appSlug,
      ownerId: request.auth!.userId,
      prefix: effectivePrefix,
      includeTrashed: q.includeTrashed === 'true',
      limit: q.limit ? Number.parseInt(q.limit, 10) : undefined,
      offset: q.offset ? Number.parseInt(q.offset, 10) : undefined,
    });
    return reply.send(list);
  });

  app.put(
    '/v1/apps/:appSlug/files/content',
    { preHandler: requireAuth, bodyLimit: config.MAX_DIRECT_UPLOAD_BYTES },
    async (request, reply) => {
      const { appSlug } = request.params as { appSlug: string };
      const q = request.query as { path?: string; expectedVersion?: string; deviceId?: string };
      if (!q.path) {
        return reply.code(400).send({ error: 'MISSING_PATH', message: 'Paramètre query ?path=... requis' });
      }
      const access = assertAppAccess(request.auth!, appSlug, 'files:write', q.path);
      if (!access.ok)
        return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
      const appRow = await apps.getBySlug(appSlug);
      if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

      const body = Buffer.isBuffer(request.body)
        ? request.body
        : typeof request.body === 'string'
          ? Buffer.from(request.body, 'utf8')
          : Buffer.alloc(0);

      const expectedVersion =
        q.expectedVersion !== undefined ? Number.parseInt(q.expectedVersion, 10) : undefined;
      try {
        const res = await files.putDirect({
          appSlug,
          ownerId: request.auth!.userId,
          path: q.path,
          contentType: request.headers['content-type']?.split(';')[0] || 'application/octet-stream',
          body,
          expectedVersion: Number.isNaN(expectedVersion) ? undefined : expectedVersion,
          deviceId: q.deviceId ?? null,
        });
        return reply.code(res.created ? 201 : 200).send(res.file);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.get('/v1/apps/:appSlug/files/:id/content', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, id } = request.params as { appSlug: string; id: string };
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });
    try {
      const found = await files.getById(appSlug, request.auth!.userId, id);
      if (!found || found.record.trashedAt) {
        return reply.code(404).send({ error: 'NOT_FOUND', message: 'Fichier introuvable' });
      }
      const access = assertAppAccess(request.auth!, appSlug, 'files:read', found.record.path);
      if (!access.ok)
        return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });

      const { record, stream, sizeBytes } = await files.getStreamById(appSlug, request.auth!.userId, id);
      reply.header('content-type', record.contentType);
      reply.header('content-length', String(sizeBytes));
      reply.header('etag', `"${record.sha256}"`);
      reply.header('x-stockez-version', String(record.version));
      return reply.send(stream);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post('/v1/apps/:appSlug/files/:id/move', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, id } = request.params as { appSlug: string; id: string };
    const parsed = moveBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const access = assertAppAccess(request.auth!, appSlug, 'files:write', parsed.data.newPath);
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

    try {
      const moved = await files.move({
        appSlug,
        ownerId: request.auth!.userId,
        fileId: id,
        newPath: parsed.data.newPath,
        expectedVersion: parsed.data.expectedVersion,
      });
      return reply.send(moved);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.delete('/v1/apps/:appSlug/files/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, id } = request.params as { appSlug: string; id: string };
    const access = assertAppAccess(request.auth!, appSlug, 'files:write');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });
    try {
      const trashed = await files.trash(appSlug, request.auth!.userId, id);
      return reply.send(trashed);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.post('/v1/apps/:appSlug/files/:id/restore', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, id } = request.params as { appSlug: string; id: string };
    const access = assertAppAccess(request.auth!, appSlug, 'files:write');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });
    try {
      const restored = await files.restore(appSlug, request.auth!.userId, id);
      return reply.send(restored);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  // ── Envois reprenables par morceaux ─────────────────────────────────────────
  app.post('/v1/apps/:appSlug/uploads', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug } = request.params as { appSlug: string };
    const parsed = initUploadBody.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
    }
    const access = assertAppAccess(request.auth!, appSlug, 'files:write', parsed.data.path);
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) return reply.code(404).send({ error: 'APP_NOT_FOUND', message: 'Application inconnue' });

    try {
      const session = await files.initChunkedUpload({
        appSlug,
        ownerId: request.auth!.userId,
        path: parsed.data.path,
        contentType: parsed.data.contentType ?? 'application/octet-stream',
        totalSize: parsed.data.totalSize,
        chunkSize: Math.min(parsed.data.chunkSize, config.MAX_CHUNK_BYTES),
        expectedSha256: parsed.data.expectedSha256,
        expectedVersion: parsed.data.expectedVersion,
        deviceId: parsed.data.deviceId ?? null,
      });
      return reply.code(201).send(session);
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.get('/v1/apps/:appSlug/uploads/:uploadId', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, uploadId } = request.params as { appSlug: string; uploadId: string };
    const access = assertAppAccess(request.auth!, appSlug, 'files:write');
    if (!access.ok)
      return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
    try {
      await rejectSpaceSession(appSlug, request.auth!.userId, uploadId);
      return reply.send(await files.getUploadStatus(appSlug, request.auth!.userId, uploadId));
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.put(
    '/v1/apps/:appSlug/uploads/:uploadId/chunks/:index',
    { preHandler: requireAuth, bodyLimit: config.MAX_CHUNK_BYTES },
    async (request, reply) => {
      const { appSlug, uploadId, index } = request.params as {
        appSlug: string;
        uploadId: string;
        index: string;
      };
      const access = assertAppAccess(request.auth!, appSlug, 'files:write');
      if (!access.ok)
        return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
      const chunkIndex = Number.parseInt(index, 10);
      if (Number.isNaN(chunkIndex)) {
        return reply.code(400).send({ error: 'INVALID_CHUNK_INDEX', message: 'Index invalide' });
      }
      const data = Buffer.isBuffer(request.body)
        ? request.body
        : typeof request.body === 'string'
          ? Buffer.from(request.body, 'utf8')
          : Buffer.alloc(0);

      try {
        await rejectSpaceSession(appSlug, request.auth!.userId, uploadId);
        const res = await files.putUploadChunk({
          appSlug,
          ownerId: request.auth!.userId,
          uploadId,
          chunkIndex,
          data,
        });
        return reply.send(res);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.post(
    '/v1/apps/:appSlug/uploads/:uploadId/complete',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, uploadId } = request.params as { appSlug: string; uploadId: string };
      const access = assertAppAccess(request.auth!, appSlug, 'files:write');
      if (!access.ok)
        return reply.code(access.statusCode).send({ error: 'FORBIDDEN', message: access.message });
      try {
        await rejectSpaceSession(appSlug, request.auth!.userId, uploadId);
        const file = await files.completeChunkedUpload(appSlug, request.auth!.userId, uploadId);
        return reply.code(201).send(file);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );
}
