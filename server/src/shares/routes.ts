import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppRegistryService } from '../apps/service.js';
import { assertAppAccess, type AuthContext } from '../auth/middleware.js';
import type { ChangeHub } from '../changes/hub.js';
import type { ServerConfig } from '../config.js';
import type { DbClient } from '../db/client.js';
import { FileServiceError, normalizeFilePath, type FileService } from '../files/service.js';
import {
  isUuid,
  normalizeSpacePrefix,
  pathInPrefix,
  resolveSpaceAccess,
  serializeSpace,
  tokenAllowsFilePath,
  tokenCoversSpace,
  type SpaceAccess,
  type SpaceRow,
} from './access.js';

const COLLECTION_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const RECORD_ID_MAX = 200;

const createSpaceBody = z.object({
  name: z.string().trim().min(1).max(120),
  pathPrefix: z.string().min(1).max(512),
});

const shareBody = z.object({
  email: z.string().trim().email().max(320),
  role: z.enum(['editor', 'viewer']).default('editor'),
});

const roleBody = z.object({ role: z.enum(['editor', 'viewer']) });

const attachBody = z.object({
  collection: z.string().regex(COLLECTION_RE),
  id: z.string().min(1).max(RECORD_ID_MAX),
});

const upsertBody = z.object({
  data: z.record(z.unknown()),
  expectedVersion: z.number().int().min(0).optional(),
});

const patchBody = z.object({
  patch: z.record(z.unknown()),
  expectedVersion: z.number().int().min(1).optional(),
});

const moveBody = z.object({
  newPath: z.string().min(1).max(512),
  expectedVersion: z.number().int().min(1).optional(),
});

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

interface RecordRow {
  owner_id: string;
  collection: string;
  id: string;
  data: Record<string, unknown>;
  version: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  updated_by: string | null;
}

const RECORD_COLS =
  'r.owner_id, r.collection, r.id, r.data, r.version::text, r.created_at, r.updated_at, r.deleted_at, r.updated_by';

function serializeRecord(r: RecordRow) {
  return {
    id: r.id,
    collection: r.collection,
    ownerId: r.owner_id,
    data: r.data,
    version: Number(r.version),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
    updatedBy: r.updated_by ?? r.owner_id,
  };
}

class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const notFoundSpace = () =>
  new HttpError(404, 'SPACE_NOT_FOUND', 'Espace introuvable ou non partagé avec vous');

export function registerShareRoutes(
  app: FastifyInstance,
  config: ServerConfig,
  db: DbClient,
  apps: AppRegistryService,
  files: FileService,
  hub: ChangeHub,
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  const handleError = (err: unknown, reply: FastifyReply) => {
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send({ error: err.code, message: err.message });
    }
    if (err instanceof FileServiceError) {
      return reply.code(err.statusCode).send({ error: err.code, message: err.message, ...err.extra });
    }
    throw err;
  };

  async function requireApp(appSlug: string) {
    const appRow = await apps.getBySlug(appSlug);
    if (!appRow) throw new HttpError(404, 'APP_NOT_FOUND', 'Application inconnue');
    return appRow;
  }

  function checkScope(
    auth: AuthContext,
    appSlug: string,
    scope: 'data:read' | 'data:write' | 'files:read' | 'files:write',
  ) {
    const access = assertAppAccess(auth, appSlug, scope);
    if (!access.ok) throw new HttpError(access.statusCode, 'FORBIDDEN', access.message);
  }

  /** Accès à un espace, en tenant compte du préfixe éventuel d'un jeton stk_. */
  async function loadSpace(auth: AuthContext, appSlug: string, spaceId: string): Promise<SpaceAccess> {
    const access = await resolveSpaceAccess(db, appSlug, spaceId, auth.userId);
    if (!access) throw notFoundSpace();
    if (!tokenCoversSpace(auth, access.space.path_prefix)) {
      throw new HttpError(403, 'FORBIDDEN', 'Ce jeton est restreint à un autre préfixe de fichiers');
    }
    return access;
  }

  function requireOwner(access: SpaceAccess) {
    if (access.role !== 'owner') {
      throw new HttpError(403, 'OWNER_ONLY', 'Seul le propriétaire de l’espace peut gérer son partage');
    }
  }

  function requireWriter(access: SpaceAccess) {
    if (!access.canWrite) {
      throw new HttpError(403, 'READ_ONLY', 'Accès en lecture seule sur cet espace');
    }
  }

  /** Chemin de fichier autorisé dans l'espace et par le jeton. */
  function checkSpaceFilePath(auth: AuthContext, access: SpaceAccess, path: string) {
    if (!pathInPrefix(path, access.space.path_prefix)) {
      throw new HttpError(403, 'OUTSIDE_SPACE', 'Ce chemin est en dehors de l’espace partagé');
    }
    if (!tokenAllowsFilePath(auth, path)) {
      throw new HttpError(403, 'FORBIDDEN', 'Accès restreint à un autre préfixe de fichiers');
    }
  }

  async function loadSpaceFile(auth: AuthContext, appSlug: string, access: SpaceAccess, fileId: string) {
    if (!isUuid(fileId)) throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable');
    const found = await files.getById(appSlug, access.space.owner_id, fileId);
    if (!found) throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable');
    if (!pathInPrefix(found.record.path, access.space.path_prefix)) {
      throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable');
    }
    if (!tokenAllowsFilePath(auth, found.record.path)) {
      throw new HttpError(403, 'FORBIDDEN', 'Accès restreint à un autre préfixe de fichiers');
    }
    return found;
  }

  function safePath(raw: string): string {
    return normalizeFilePath(raw);
  }

  // ── Espaces ────────────────────────────────────────────────────────────────
  app.post('/v1/apps/:appSlug/spaces', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug } = request.params as { appSlug: string };
    const auth = request.auth!;
    try {
      checkScope(auth, appSlug, 'files:write');
      await requireApp(appSlug);
      const parsed = createSpaceBody.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
      }
      let prefix: string;
      try {
        prefix = normalizeSpacePrefix(parsed.data.pathPrefix);
      } catch {
        return reply.code(400).send({ error: 'INVALID_PREFIX', message: 'Préfixe de chemin invalide' });
      }
      if (!tokenCoversSpace(auth, prefix)) {
        throw new HttpError(403, 'FORBIDDEN', 'Ce jeton est restreint à un autre préfixe de fichiers');
      }
      const ins = await db.query<SpaceRow>(
        `INSERT INTO stockez_core.spaces (app_slug, owner_id, name, path_prefix)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (app_slug, owner_id, path_prefix) DO NOTHING
         RETURNING *`,
        [appSlug, auth.userId, parsed.data.name, prefix],
      );
      if (!ins.rows[0]) {
        return reply
          .code(409)
          .send({ error: 'SPACE_EXISTS', message: 'Un espace existe déjà pour ce préfixe' });
      }
      return reply.code(201).send(serializeSpace(ins.rows[0], 'owner'));
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.get('/v1/apps/:appSlug/spaces', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug } = request.params as { appSlug: string };
    const auth = request.auth!;
    try {
      checkScope(auth, appSlug, 'data:read');
      await requireApp(appSlug);
      const owned = await db.query<SpaceRow>(
        `SELECT * FROM stockez_core.spaces WHERE app_slug = $1 AND owner_id = $2 ORDER BY created_at ASC`,
        [appSlug, auth.userId],
      );
      const shared = await db.query<SpaceRow & { member_role: 'editor' | 'viewer'; owner_email: string }>(
        `SELECT s.*, m.role AS member_role, u.email AS owner_email
         FROM stockez_core.space_members m
         JOIN stockez_core.spaces s ON s.id = m.space_id
         JOIN stockez_core.users u ON u.id = s.owner_id
         WHERE s.app_slug = $1 AND m.user_id = $2
         ORDER BY m.created_at ASC`,
        [appSlug, auth.userId],
      );
      return reply.send({
        owned: owned.rows
          .filter((s) => tokenCoversSpace(auth, s.path_prefix))
          .map((s) => serializeSpace(s, 'owner')),
        sharedWithMe: shared.rows
          .filter((s) => tokenCoversSpace(auth, s.path_prefix))
          .map((s) => ({ ...serializeSpace(s, s.member_role), ownerEmail: s.owner_email })),
      });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.get('/v1/apps/:appSlug/spaces/:spaceId', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
    try {
      checkScope(request.auth!, appSlug, 'data:read');
      await requireApp(appSlug);
      const access = await loadSpace(request.auth!, appSlug, spaceId);
      return reply.send(serializeSpace(access.space, access.role));
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.delete('/v1/apps/:appSlug/spaces/:spaceId', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
    try {
      checkScope(request.auth!, appSlug, 'files:write');
      await requireApp(appSlug);
      const access = await loadSpace(request.auth!, appSlug, spaceId);
      requireOwner(access);
      // Supprime l'espace et ses partages ; les fichiers et enregistrements du propriétaire restent intacts.
      await db.query('DELETE FROM stockez_core.spaces WHERE id = $1', [spaceId]);
      return reply.send({ deleted: true });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  // ── Membres ────────────────────────────────────────────────────────────────
  app.post(
    '/v1/apps/:appSlug/spaces/:spaceId/members',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'files:write');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireOwner(access);
        const parsed = shareBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
        }
        const target = await db.query<{ id: string; email: string }>(
          `SELECT id, email FROM stockez_core.users WHERE lower(email) = lower($1) AND disabled_at IS NULL`,
          [parsed.data.email],
        );
        const user = target.rows[0];
        if (!user) {
          return reply.code(404).send({
            error: 'USER_NOT_FOUND',
            message:
              'Aucun compte trouvé pour cette adresse e-mail. La personne invitée doit d’abord créer son compte.',
          });
        }
        if (user.id === auth.userId) {
          return reply
            .code(400)
            .send({ error: 'CANNOT_SHARE_WITH_SELF', message: 'Vous êtes déjà propriétaire de cet espace.' });
        }
        const saved = await db.query<{ role: string; created_at: string }>(
          `INSERT INTO stockez_core.space_members (space_id, user_id, role, invited_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = now()
         RETURNING role, created_at`,
          [spaceId, user.id, parsed.data.role, auth.userId],
        );
        return reply.send({
          spaceId,
          userId: user.id,
          email: user.email,
          role: saved.rows[0].role,
          createdAt: saved.rows[0].created_at,
        });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.get(
    '/v1/apps/:appSlug/spaces/:spaceId/members',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
      try {
        checkScope(request.auth!, appSlug, 'data:read');
        await requireApp(appSlug);
        const access = await loadSpace(request.auth!, appSlug, spaceId);
        const owner = await db.query<{ email: string }>(
          `SELECT email FROM stockez_core.users WHERE id = $1`,
          [access.space.owner_id],
        );
        const members = await db.query<{ user_id: string; email: string; role: string; created_at: string }>(
          `SELECT m.user_id, u.email, m.role, m.created_at
         FROM stockez_core.space_members m
         JOIN stockez_core.users u ON u.id = m.user_id
         WHERE m.space_id = $1
         ORDER BY m.created_at ASC`,
          [spaceId],
        );
        return reply.send({
          members: [
            {
              userId: access.space.owner_id,
              email: owner.rows[0]?.email ?? null,
              role: 'owner',
              createdAt: access.space.created_at,
            },
            ...members.rows.map((m) => ({
              userId: m.user_id,
              email: m.email,
              role: m.role,
              createdAt: m.created_at,
            })),
          ],
        });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.patch(
    '/v1/apps/:appSlug/spaces/:spaceId/members/:userId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, userId } = request.params as {
        appSlug: string;
        spaceId: string;
        userId: string;
      };
      try {
        checkScope(request.auth!, appSlug, 'files:write');
        await requireApp(appSlug);
        const access = await loadSpace(request.auth!, appSlug, spaceId);
        requireOwner(access);
        const parsed = roleBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
        }
        if (!isUuid(userId)) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable');
        const up = await db.query(
          `UPDATE stockez_core.space_members SET role = $3, updated_at = now() WHERE space_id = $1 AND user_id = $2`,
          [spaceId, userId, parsed.data.role],
        );
        if (up.rowCount === 0) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable');
        return reply.send({ spaceId, userId, role: parsed.data.role });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // Retrait par le propriétaire, ou départ volontaire du membre lui-même.
  app.delete(
    '/v1/apps/:appSlug/spaces/:spaceId/members/:userId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, userId } = request.params as {
        appSlug: string;
        spaceId: string;
        userId: string;
      };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'data:read');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        const target = userId === 'me' ? auth.userId : userId;
        if (access.role !== 'owner') {
          if (target !== auth.userId) {
            throw new HttpError(403, 'OWNER_ONLY', 'Seul le propriétaire peut retirer un autre membre');
          }
        } else if (target !== auth.userId) {
          checkScope(auth, appSlug, 'files:write');
        }
        if (target === access.space.owner_id) {
          throw new HttpError(
            400,
            'CANNOT_REMOVE_OWNER',
            'Le propriétaire ne peut pas quitter son propre espace',
          );
        }
        if (!isUuid(target)) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable');
        const del = await db.query(
          `DELETE FROM stockez_core.space_members WHERE space_id = $1 AND user_id = $2`,
          [spaceId, target],
        );
        if (del.rowCount === 0) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'Membre introuvable');
        return reply.send({ removed: true, userId: target });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // ── Enregistrements associés ───────────────────────────────────────────────
  app.get(
    '/v1/apps/:appSlug/spaces/:spaceId/records',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
      try {
        checkScope(request.auth!, appSlug, 'data:read');
        const appRow = await requireApp(appSlug);
        const access = await loadSpace(request.auth!, appSlug, spaceId);
        const res = await db.query<{ collection: string; record_id: string; created_at: string }>(
          `SELECT sr.collection, sr.record_id, sr.created_at
         FROM stockez_core.space_records sr
         WHERE sr.space_id = $1
         ORDER BY sr.collection, sr.record_id`,
          [spaceId],
        );
        void appRow;
        return reply.send({
          items: res.rows.map((r) => ({
            collection: r.collection,
            id: r.record_id,
            attachedAt: r.created_at,
          })),
        });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // Association d'un enregistrement existant du propriétaire (propriétaire uniquement).
  app.put(
    '/v1/apps/:appSlug/spaces/:spaceId/records',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
      try {
        checkScope(request.auth!, appSlug, 'data:write');
        const appRow = await requireApp(appSlug);
        const access = await loadSpace(request.auth!, appSlug, spaceId);
        requireOwner(access);
        const parsed = attachBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
        }
        const { collection, id } = parsed.data;
        const exists = await db.query(
          `SELECT 1 FROM "${appRow.schema_name}".records WHERE owner_id = $1 AND collection = $2 AND id = $3`,
          [access.space.owner_id, collection, id],
        );
        if (exists.rows.length === 0) {
          return reply.code(404).send({ error: 'NOT_FOUND', message: 'Enregistrement introuvable' });
        }
        await db.query(
          `INSERT INTO stockez_core.space_records (space_id, app_slug, owner_id, collection, record_id, attached_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT DO NOTHING`,
          [spaceId, appSlug, access.space.owner_id, collection, id, request.auth!.userId],
        );
        return reply.send({ attached: true, collection, id });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.delete(
    '/v1/apps/:appSlug/spaces/:spaceId/records/:collection/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, collection, id } = request.params as {
        appSlug: string;
        spaceId: string;
        collection: string;
        id: string;
      };
      try {
        checkScope(request.auth!, appSlug, 'data:write');
        await requireApp(appSlug);
        const access = await loadSpace(request.auth!, appSlug, spaceId);
        requireOwner(access);
        const del = await db.query(
          `DELETE FROM stockez_core.space_records WHERE space_id = $1 AND collection = $2 AND record_id = $3`,
          [spaceId, collection, id],
        );
        if (del.rowCount === 0)
          throw new HttpError(404, 'NOT_FOUND', 'Enregistrement non associé à cet espace');
        return reply.send({ detached: true });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.get(
    '/v1/apps/:appSlug/spaces/:spaceId/data/:collection',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, collection } = request.params as {
        appSlug: string;
        spaceId: string;
        collection: string;
      };
      const q = request.query as { limit?: string; offset?: string; includeDeleted?: string };
      try {
        checkScope(request.auth!, appSlug, 'data:read');
        const appRow = await requireApp(appSlug);
        const access = await loadSpace(request.auth!, appSlug, spaceId);
        if (!COLLECTION_RE.test(collection)) {
          throw new HttpError(400, 'INVALID_COLLECTION', 'Nom de collection invalide');
        }
        const limit = Math.min(500, Math.max(1, Number.parseInt(q.limit ?? '100', 10) || 100));
        const offset = Math.max(0, Number.parseInt(q.offset ?? '0', 10) || 0);
        const res = await db.query<RecordRow>(
          `SELECT ${RECORD_COLS}
           FROM "${appRow.schema_name}".records r
           JOIN stockez_core.space_records sr
             ON sr.space_id = $1 AND sr.collection = r.collection AND sr.record_id = r.id
           WHERE r.owner_id = $2 AND r.collection = $3
             ${q.includeDeleted === 'true' ? '' : 'AND r.deleted_at IS NULL'}
           ORDER BY r.updated_at DESC, r.id ASC
           LIMIT $4 OFFSET $5`,
          [spaceId, access.space.owner_id, collection, limit, offset],
        );
        return reply.send({
          items: res.rows.map(serializeRecord),
          limit,
          offset,
          hasMore: res.rows.length === limit,
        });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  async function attachedRecord(
    schema: string,
    access: SpaceAccess,
    spaceId: string,
    collection: string,
    id: string,
    forUpdate = false,
    executor: DbClient | Parameters<Parameters<DbClient['transaction']>[0]>[0] = db,
  ) {
    const res = await executor.query<RecordRow>(
      `SELECT ${RECORD_COLS}
       FROM "${schema}".records r
       JOIN stockez_core.space_records sr
         ON sr.space_id = $4 AND sr.collection = r.collection AND sr.record_id = r.id
       WHERE r.owner_id = $1 AND r.collection = $2 AND r.id = $3
       ${forUpdate ? 'FOR UPDATE OF r' : ''}`,
      [access.space.owner_id, collection, id, spaceId],
    );
    return res.rows[0];
  }

  app.get(
    '/v1/apps/:appSlug/spaces/:spaceId/data/:collection/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, collection, id } = request.params as {
        appSlug: string;
        spaceId: string;
        collection: string;
        id: string;
      };
      try {
        checkScope(request.auth!, appSlug, 'data:read');
        const appRow = await requireApp(appSlug);
        const access = await loadSpace(request.auth!, appSlug, spaceId);
        if (!COLLECTION_RE.test(collection)) {
          throw new HttpError(400, 'INVALID_COLLECTION', 'Nom de collection invalide');
        }
        const row = await attachedRecord(appRow.schema_name, access, spaceId, collection, id);
        if (!row || row.deleted_at) throw new HttpError(404, 'NOT_FOUND', 'Enregistrement introuvable');
        return reply.send(serializeRecord(row));
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.put(
    '/v1/apps/:appSlug/spaces/:spaceId/data/:collection/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, collection, id } = request.params as {
        appSlug: string;
        spaceId: string;
        collection: string;
        id: string;
      };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'data:write');
        const appRow = await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        if (!COLLECTION_RE.test(collection) || id.length < 1 || id.length > RECORD_ID_MAX) {
          throw new HttpError(400, 'INVALID_COLLECTION', 'Collection ou identifiant invalide');
        }
        const parsed = upsertBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
        }
        const schema = appRow.schema_name;
        const ownerId = access.space.owner_id;
        const outcome = await db.transaction(async (tx) => {
          const attached = await attachedRecord(schema, access, spaceId, collection, id, true, tx);
          const existing = await tx.query<{ version: string }>(
            `SELECT version::text FROM "${schema}".records
             WHERE owner_id = $1 AND collection = $2 AND id = $3 FOR UPDATE`,
            [ownerId, collection, id],
          );
          // Un enregistrement privé du propriétaire (non associé) ne peut pas être écrasé par un membre.
          if (existing.rows[0] && !attached && access.role !== 'owner') {
            return { forbidden: true as const };
          }
          const currentVersion = existing.rows[0] ? Number(existing.rows[0].version) : 0;
          if (parsed.data.expectedVersion !== undefined && parsed.data.expectedVersion !== currentVersion) {
            return { conflict: true as const, currentVersion };
          }
          const nextVersion = currentVersion + 1;
          const saved = await tx.query<RecordRow>(
            `INSERT INTO "${schema}".records AS r (owner_id, collection, id, data, version, deleted_at, updated_by)
             VALUES ($1, $2, $3, $4::jsonb, $5, NULL, $6)
             ON CONFLICT (owner_id, collection, id)
             DO UPDATE SET data = EXCLUDED.data, version = EXCLUDED.version, updated_at = now(),
                           deleted_at = NULL, updated_by = EXCLUDED.updated_by
             RETURNING owner_id, collection, id, data, version::text, created_at, updated_at, deleted_at, updated_by`,
            [ownerId, collection, id, JSON.stringify(parsed.data.data), nextVersion, auth.userId],
          );
          if (!attached) {
            await tx.query(
              `INSERT INTO stockez_core.space_records (space_id, app_slug, owner_id, collection, record_id, attached_by)
               VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`,
              [spaceId, appSlug, ownerId, collection, id, auth.userId],
            );
          }
          await hub.recordAndPublish(tx, {
            appSlug,
            ownerId,
            entityType: 'record',
            collectionOrPath: collection,
            entityId: id,
            op: 'upsert',
            version: nextVersion,
            payload: { updatedAt: saved.rows[0].updated_at, updatedBy: auth.userId },
          });
          return { row: saved.rows[0], created: !existing.rows[0] };
        });
        if ('forbidden' in outcome) {
          throw new HttpError(403, 'NOT_IN_SPACE', 'Cet enregistrement n’est pas associé à cet espace');
        }
        if ('conflict' in outcome) {
          return reply.code(409).send({
            error: 'VERSION_CONFLICT',
            message: 'Conflit de version sur cet enregistrement',
            currentVersion: outcome.currentVersion,
          });
        }
        return reply.code(outcome.created ? 201 : 200).send(serializeRecord(outcome.row));
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.patch(
    '/v1/apps/:appSlug/spaces/:spaceId/data/:collection/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, collection, id } = request.params as {
        appSlug: string;
        spaceId: string;
        collection: string;
        id: string;
      };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'data:write');
        const appRow = await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        const parsed = patchBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
        }
        const schema = appRow.schema_name;
        const outcome = await db.transaction(async (tx) => {
          const current = await attachedRecord(schema, access, spaceId, collection, id, true, tx);
          if (!current || current.deleted_at) return { notFound: true as const };
          const currentVersion = Number(current.version);
          if (parsed.data.expectedVersion !== undefined && parsed.data.expectedVersion !== currentVersion) {
            return { conflict: true as const, currentVersion };
          }
          const nextVersion = currentVersion + 1;
          const merged = { ...current.data, ...parsed.data.patch };
          const saved = await tx.query<RecordRow>(
            `UPDATE "${schema}".records
             SET data = $4::jsonb, version = $5, updated_at = now(), updated_by = $6
             WHERE owner_id = $1 AND collection = $2 AND id = $3
             RETURNING owner_id, collection, id, data, version::text, created_at, updated_at, deleted_at, updated_by`,
            [access.space.owner_id, collection, id, JSON.stringify(merged), nextVersion, auth.userId],
          );
          await hub.recordAndPublish(tx, {
            appSlug,
            ownerId: access.space.owner_id,
            entityType: 'record',
            collectionOrPath: collection,
            entityId: id,
            op: 'upsert',
            version: nextVersion,
            payload: { updatedAt: saved.rows[0].updated_at, updatedBy: auth.userId },
          });
          return { row: saved.rows[0] };
        });
        if ('notFound' in outcome) throw new HttpError(404, 'NOT_FOUND', 'Enregistrement introuvable');
        if ('conflict' in outcome) {
          return reply.code(409).send({
            error: 'VERSION_CONFLICT',
            message: 'Conflit de version sur cet enregistrement',
            currentVersion: outcome.currentVersion,
          });
        }
        return reply.send(serializeRecord(outcome.row));
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.delete(
    '/v1/apps/:appSlug/spaces/:spaceId/data/:collection/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, collection, id } = request.params as {
        appSlug: string;
        spaceId: string;
        collection: string;
        id: string;
      };
      const q = request.query as { expectedVersion?: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'data:write');
        const appRow = await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        const expectedVersion =
          q.expectedVersion !== undefined ? Number.parseInt(q.expectedVersion, 10) : undefined;
        const schema = appRow.schema_name;
        const outcome = await db.transaction(async (tx) => {
          const current = await attachedRecord(schema, access, spaceId, collection, id, true, tx);
          if (!current || current.deleted_at) return { notFound: true as const };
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
            `UPDATE "${schema}".records
             SET deleted_at = now(), updated_at = now(), version = $4, updated_by = $5
             WHERE owner_id = $1 AND collection = $2 AND id = $3`,
            [access.space.owner_id, collection, id, nextVersion, auth.userId],
          );
          await hub.recordAndPublish(tx, {
            appSlug,
            ownerId: access.space.owner_id,
            entityType: 'record',
            collectionOrPath: collection,
            entityId: id,
            op: 'delete',
            version: nextVersion,
            payload: { updatedBy: auth.userId },
          });
          return { version: nextVersion };
        });
        if ('notFound' in outcome) throw new HttpError(404, 'NOT_FOUND', 'Enregistrement introuvable');
        if ('conflict' in outcome) {
          return reply.code(409).send({
            error: 'VERSION_CONFLICT',
            message: 'Conflit de version sur cet enregistrement',
            currentVersion: outcome.currentVersion,
          });
        }
        return reply.send({ deleted: true, version: outcome.version });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // ── Fichiers de l'espace ───────────────────────────────────────────────────
  app.get('/v1/apps/:appSlug/spaces/:spaceId/files', { preHandler: requireAuth }, async (request, reply) => {
    const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
    const q = request.query as { prefix?: string; includeTrashed?: string; limit?: string; offset?: string };
    const auth = request.auth!;
    try {
      checkScope(auth, appSlug, 'files:read');
      await requireApp(appSlug);
      const access = await loadSpace(auth, appSlug, spaceId);
      const limit = Math.min(500, Math.max(1, q.limit ? Number.parseInt(q.limit, 10) || 100 : 100));
      const offset = Math.max(0, q.offset ? Number.parseInt(q.offset, 10) || 0 : 0);
      const where = ['app_slug = $1', 'owner_id = $2', 'stockez_core.path_in_prefix(path, $3)'];
      const params: unknown[] = [appSlug, access.space.owner_id, access.space.path_prefix];
      if (q.includeTrashed !== 'true') where.push('trashed_at IS NULL');
      if (q.prefix) {
        params.push(`${q.prefix.replace(/^\/+/, '')}%`);
        where.push(`path LIKE $${params.length}`);
      }
      if (auth.authKind === 'api_token' && auth.pathPrefix) {
        params.push(`${auth.pathPrefix.replace(/^\/+/, '')}%`);
        where.push(`path LIKE $${params.length}`);
      }
      params.push(limit, offset);
      const res = await db.query<{
        id: string;
        app_slug: string;
        owner_id: string;
        path: string;
        size_bytes: string;
        sha256: string;
        content_type: string;
        version: string;
        device_id: string | null;
        metadata: Record<string, unknown>;
        trashed_at: string | null;
        created_at: string;
        updated_at: string;
        updated_by: string | null;
      }>(
        `SELECT * FROM stockez_core.files WHERE ${where.join(' AND ')}
         ORDER BY path ASC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return reply.send({
        items: res.rows.map((r) => ({
          id: r.id,
          appSlug: r.app_slug,
          ownerId: r.owner_id,
          path: r.path,
          sizeBytes: Number(r.size_bytes),
          sha256: r.sha256,
          contentType: r.content_type,
          version: Number(r.version),
          deviceId: r.device_id,
          metadata: r.metadata,
          trashedAt: r.trashed_at,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          updatedBy: r.updated_by ?? r.owner_id,
        })),
        limit,
        offset,
        hasMore: res.rows.length === limit,
      });
    } catch (err) {
      return handleError(err, reply);
    }
  });

  app.put(
    '/v1/apps/:appSlug/spaces/:spaceId/files/content',
    { preHandler: requireAuth, bodyLimit: config.MAX_DIRECT_UPLOAD_BYTES },
    async (request, reply) => {
      const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
      const q = request.query as { path?: string; expectedVersion?: string; deviceId?: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'files:write');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        if (!q.path) throw new HttpError(400, 'MISSING_PATH', 'Paramètre query ?path=... requis');
        const path = safePath(q.path);
        checkSpaceFilePath(auth, access, path);
        const body = Buffer.isBuffer(request.body)
          ? request.body
          : typeof request.body === 'string'
            ? Buffer.from(request.body, 'utf8')
            : Buffer.alloc(0);
        const expectedVersion =
          q.expectedVersion !== undefined ? Number.parseInt(q.expectedVersion, 10) : undefined;
        const res = await files.putDirect({
          appSlug,
          ownerId: access.space.owner_id,
          actorId: auth.userId,
          path,
          contentType: request.headers['content-type']?.split(';')[0] || 'application/octet-stream',
          body,
          expectedVersion: Number.isNaN(expectedVersion) ? undefined : expectedVersion,
          deviceId: q.deviceId ?? null,
        });
        return reply.code(res.created ? 201 : 200).send({ ...res.file, ownerId: access.space.owner_id });
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.get(
    '/v1/apps/:appSlug/spaces/:spaceId/files/:id/content',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, id } = request.params as { appSlug: string; spaceId: string; id: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'files:read');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        const found = await loadSpaceFile(auth, appSlug, access, id);
        if (found.record.trashedAt) throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable');
        const { record, stream, sizeBytes } = await files.getStreamById(appSlug, access.space.owner_id, id);
        reply.header('content-type', record.contentType);
        reply.header('content-length', String(sizeBytes));
        reply.header('etag', `"${record.sha256}"`);
        reply.header('x-stockez-version', String(record.version));
        return reply.send(stream);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.post(
    '/v1/apps/:appSlug/spaces/:spaceId/files/:id/move',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, id } = request.params as { appSlug: string; spaceId: string; id: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'files:write');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        const parsed = moveBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
        }
        await loadSpaceFile(auth, appSlug, access, id);
        const newPath = safePath(parsed.data.newPath);
        checkSpaceFilePath(auth, access, newPath);
        const moved = await files.move({
          appSlug,
          ownerId: access.space.owner_id,
          actorId: auth.userId,
          fileId: id,
          newPath,
          expectedVersion: parsed.data.expectedVersion,
        });
        return reply.send(moved);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.delete(
    '/v1/apps/:appSlug/spaces/:spaceId/files/:id',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, id } = request.params as { appSlug: string; spaceId: string; id: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'files:write');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        const found = await loadSpaceFile(auth, appSlug, access, id);
        if (found.record.trashedAt) throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable');
        return reply.send(await files.trash(appSlug, access.space.owner_id, id, auth.userId));
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.post(
    '/v1/apps/:appSlug/spaces/:spaceId/files/:id/restore',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, id } = request.params as { appSlug: string; spaceId: string; id: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'files:write');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        const found = await loadSpaceFile(auth, appSlug, access, id);
        if (!found.record.trashedAt)
          throw new HttpError(404, 'NOT_FOUND', 'Fichier introuvable dans la corbeille');
        return reply.send(await files.restore(appSlug, access.space.owner_id, id, auth.userId));
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  // ── Envois par morceaux dans l'espace ──────────────────────────────────────
  app.post(
    '/v1/apps/:appSlug/spaces/:spaceId/uploads',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId } = request.params as { appSlug: string; spaceId: string };
      const auth = request.auth!;
      try {
        checkScope(auth, appSlug, 'files:write');
        await requireApp(appSlug);
        const access = await loadSpace(auth, appSlug, spaceId);
        requireWriter(access);
        const parsed = initUploadBody.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ error: 'VALIDATION_ERROR', issues: parsed.error.issues });
        }
        const path = safePath(parsed.data.path);
        checkSpaceFilePath(auth, access, path);
        const session = await files.initChunkedUpload({
          appSlug,
          ownerId: auth.userId,
          path,
          contentType: parsed.data.contentType ?? 'application/octet-stream',
          totalSize: parsed.data.totalSize,
          chunkSize: Math.min(parsed.data.chunkSize, config.MAX_CHUNK_BYTES),
          expectedSha256: parsed.data.expectedSha256,
          expectedVersion: parsed.data.expectedVersion,
          deviceId: parsed.data.deviceId ?? null,
          spaceId,
          targetOwnerId: access.space.owner_id,
        });
        return reply.code(201).send(session);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  async function loadSpaceUpload(auth: AuthContext, appSlug: string, spaceId: string, uploadId: string) {
    if (!isUuid(uploadId)) throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Session d’envoi introuvable');
    const access = await loadSpace(auth, appSlug, spaceId);
    requireWriter(access);
    const info = await files.getUploadSessionInfo(appSlug, auth.userId, uploadId);
    if (info.spaceId !== spaceId) {
      throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Session d’envoi introuvable');
    }
    checkSpaceFilePath(auth, access, info.path);
    return access;
  }

  app.get(
    '/v1/apps/:appSlug/spaces/:spaceId/uploads/:uploadId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, uploadId } = request.params as {
        appSlug: string;
        spaceId: string;
        uploadId: string;
      };
      try {
        checkScope(request.auth!, appSlug, 'files:write');
        await loadSpaceUpload(request.auth!, appSlug, spaceId, uploadId);
        return reply.send(await files.getUploadStatus(appSlug, request.auth!.userId, uploadId));
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.put(
    '/v1/apps/:appSlug/spaces/:spaceId/uploads/:uploadId/chunks/:index',
    { preHandler: requireAuth, bodyLimit: config.MAX_CHUNK_BYTES },
    async (request, reply) => {
      const { appSlug, spaceId, uploadId, index } = request.params as {
        appSlug: string;
        spaceId: string;
        uploadId: string;
        index: string;
      };
      try {
        checkScope(request.auth!, appSlug, 'files:write');
        await loadSpaceUpload(request.auth!, appSlug, spaceId, uploadId);
        const chunkIndex = Number.parseInt(index, 10);
        if (Number.isNaN(chunkIndex)) throw new HttpError(400, 'INVALID_CHUNK_INDEX', 'Index invalide');
        const data = Buffer.isBuffer(request.body)
          ? request.body
          : typeof request.body === 'string'
            ? Buffer.from(request.body, 'utf8')
            : Buffer.alloc(0);
        return reply.send(
          await files.putUploadChunk({
            appSlug,
            ownerId: request.auth!.userId,
            uploadId,
            chunkIndex,
            data,
          }),
        );
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );

  app.post(
    '/v1/apps/:appSlug/spaces/:spaceId/uploads/:uploadId/complete',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { appSlug, spaceId, uploadId } = request.params as {
        appSlug: string;
        spaceId: string;
        uploadId: string;
      };
      try {
        checkScope(request.auth!, appSlug, 'files:write');
        await loadSpaceUpload(request.auth!, appSlug, spaceId, uploadId);
        const file = await files.completeChunkedUpload(
          appSlug,
          request.auth!.userId,
          uploadId,
          request.auth!.userId,
        );
        return reply.code(201).send(file);
      } catch (err) {
        return handleError(err, reply);
      }
    },
  );
}
