import { randomUUID } from 'node:crypto';
import type { ChangeHub } from '../changes/hub.js';
import type { DbClient } from '../db/client.js';
import type { BlobStore } from './blobStore.js';

export interface FileRecord {
  id: string;
  appSlug: string;
  path: string;
  sizeBytes: number;
  sha256: string;
  contentType: string;
  version: number;
  deviceId: string | null;
  metadata: Record<string, unknown>;
  trashedAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Auteur de la dernière modification (propriétaire ou éditeur d'un espace partagé). */
  updatedBy: string | null;
}

interface FileRow {
  id: string;
  app_slug: string;
  owner_id: string;
  path: string;
  size_bytes: string;
  sha256: string;
  content_type: string;
  blob_key: string;
  version: string;
  device_id: string | null;
  metadata: Record<string, unknown>;
  trashed_at: string | null;
  created_at: string;
  updated_at: string;
  updated_by?: string | null;
}

export class FileServiceError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function normalizeFilePath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.length > 512 || cleaned.includes('\0')) {
    throw new FileServiceError(400, 'INVALID_PATH', 'Chemin de fichier invalide');
  }
  const parts = cleaned.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new FileServiceError(400, 'INVALID_PATH', 'Chemin de fichier non autorisé');
  }
  return parts.join('/');
}

function toRecord(r: FileRow): FileRecord {
  return {
    id: r.id,
    appSlug: r.app_slug,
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
  };
}

export class FileService {
  constructor(
    private readonly db: DbClient,
    private readonly blobs: BlobStore,
    private readonly hub: ChangeHub,
  ) {}

  private makeBlobKey(
    ownerId: string,
    appSlug: string,
    fileId: string,
    version: number,
    sha256: string,
  ): string {
    return `${ownerId}/${appSlug}/${fileId}/v${version}-${sha256.slice(0, 16)}`;
  }

  async putDirect(input: {
    appSlug: string;
    ownerId: string;
    path: string;
    contentType: string;
    body: Buffer;
    expectedVersion?: number;
    deviceId?: string | null;
    metadata?: Record<string, unknown>;
    /** Utilisateur qui écrit (défaut : le propriétaire). */
    actorId?: string;
  }): Promise<{ file: FileRecord; created: boolean }> {
    const path = normalizeFilePath(input.path);
    const existingRes = await this.db.query<FileRow>(
      `SELECT * FROM stockez_core.files
       WHERE app_slug = $1 AND owner_id = $2 AND path = $3 AND trashed_at IS NULL`,
      [input.appSlug, input.ownerId, path],
    );
    const existing = existingRes.rows[0];
    const currentVersion = existing ? Number(existing.version) : 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new FileServiceError(409, 'VERSION_CONFLICT', 'Conflit de version sur ce fichier', {
        currentVersion,
      });
    }

    const fileId = existing?.id ?? randomUUID();
    const nextVersion = currentVersion + 1;
    const tempKey = `${input.ownerId}/${input.appSlug}/${fileId}/v${nextVersion}-${randomUUID().slice(0, 8)}`;
    const putRes = await this.blobs.putBuffer(tempKey, input.body);

    const saved = await this.db.transaction(async (tx) => {
      let row: FileRow;
      if (existing) {
        const up = await tx.query<FileRow>(
          `UPDATE stockez_core.files
           SET size_bytes = $2, sha256 = $3, content_type = $4, blob_key = $5,
               version = $6, device_id = $7, metadata = $8::jsonb, updated_at = now(),
               updated_by = $9
           WHERE id = $1
           RETURNING *`,
          [
            existing.id,
            putRes.sizeBytes,
            putRes.sha256,
            input.contentType,
            tempKey,
            nextVersion,
            input.deviceId ?? null,
            JSON.stringify(input.metadata ?? existing.metadata ?? {}),
            input.actorId ?? input.ownerId,
          ],
        );
        row = up.rows[0];
      } else {
        const ins = await tx.query<FileRow>(
          `INSERT INTO stockez_core.files
             (id, app_slug, owner_id, path, size_bytes, sha256, content_type, blob_key, version, device_id, metadata, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
           RETURNING *`,
          [
            fileId,
            input.appSlug,
            input.ownerId,
            path,
            putRes.sizeBytes,
            putRes.sha256,
            input.contentType,
            tempKey,
            nextVersion,
            input.deviceId ?? null,
            JSON.stringify(input.metadata ?? {}),
            input.actorId ?? input.ownerId,
          ],
        );
        row = ins.rows[0];
      }

      await this.hub.recordAndPublish(tx, {
        appSlug: input.appSlug,
        ownerId: input.ownerId,
        entityType: 'file',
        collectionOrPath: path,
        entityId: row.id,
        op: 'upsert',
        version: nextVersion,
        payload: {
          sizeBytes: putRes.sizeBytes,
          sha256: putRes.sha256,
          path,
          updatedBy: input.actorId ?? input.ownerId,
        },
      });
      return row;
    });

    return { file: toRecord(saved), created: !existing };
  }

  async initChunkedUpload(input: {
    appSlug: string;
    ownerId: string;
    path: string;
    contentType: string;
    totalSize: number;
    chunkSize: number;
    expectedSha256?: string;
    expectedVersion?: number;
    deviceId?: string | null;
    /** Espace partagé visé (envoi par un éditeur) et propriétaire de cet espace. */
    spaceId?: string | null;
    targetOwnerId?: string | null;
  }) {
    const path = normalizeFilePath(input.path);
    const totalChunks = Math.max(1, Math.ceil(input.totalSize / input.chunkSize));
    const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();

    const res = await this.db.query<{ id: string }>(
      `INSERT INTO stockez_core.upload_sessions
         (app_slug, owner_id, path, content_type, total_size, chunk_size, total_chunks,
          expected_sha256, expected_version, device_id, expires_at, space_id, target_owner_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id`,
      [
        input.appSlug,
        input.ownerId,
        path,
        input.contentType,
        input.totalSize,
        input.chunkSize,
        totalChunks,
        input.expectedSha256 ?? null,
        input.expectedVersion ?? null,
        input.deviceId ?? null,
        expiresAt,
        input.spaceId ?? null,
        input.targetOwnerId ?? null,
      ],
    );
    return {
      uploadId: res.rows[0].id,
      path,
      chunkSize: input.chunkSize,
      totalChunks,
      expiresAt,
    };
  }

  async putUploadChunk(input: {
    appSlug: string;
    ownerId: string;
    uploadId: string;
    chunkIndex: number;
    data: Buffer;
  }) {
    const res = await this.db.query<{
      id: string;
      total_chunks: number;
      status: string;
      received_chunks: number[];
    }>(
      `SELECT id, total_chunks, status, received_chunks
       FROM stockez_core.upload_sessions
       WHERE id = $1 AND app_slug = $2 AND owner_id = $3`,
      [input.uploadId, input.appSlug, input.ownerId],
    );
    const session = res.rows[0];
    if (!session || session.status !== 'open') {
      throw new FileServiceError(404, 'UPLOAD_NOT_FOUND', 'Session d’envoi introuvable ou terminée');
    }
    if (input.chunkIndex < 0 || input.chunkIndex >= session.total_chunks) {
      throw new FileServiceError(400, 'INVALID_CHUNK_INDEX', 'Index de morceau hors limites');
    }

    await this.blobs.putChunk(input.uploadId, input.chunkIndex, input.data);

    const updated = Array.from(new Set([...session.received_chunks, input.chunkIndex])).sort((a, b) => a - b);
    await this.db.query(
      `UPDATE stockez_core.upload_sessions
       SET received_chunks = $2, updated_at = now()
       WHERE id = $1`,
      [input.uploadId, updated],
    );
    return { uploadId: input.uploadId, chunkIndex: input.chunkIndex, receivedChunks: updated };
  }

  async getUploadStatus(appSlug: string, ownerId: string, uploadId: string) {
    const res = await this.db.query<{
      id: string;
      path: string;
      total_size: string;
      chunk_size: number;
      total_chunks: number;
      received_chunks: number[];
      status: string;
      expires_at: string;
    }>(
      `SELECT id, path, total_size::text, chunk_size, total_chunks, received_chunks, status, expires_at
       FROM stockez_core.upload_sessions
       WHERE id = $1 AND app_slug = $2 AND owner_id = $3`,
      [uploadId, appSlug, ownerId],
    );
    const s = res.rows[0];
    if (!s) throw new FileServiceError(404, 'UPLOAD_NOT_FOUND', 'Session d’envoi introuvable');
    return {
      uploadId: s.id,
      path: s.path,
      totalSize: Number(s.total_size),
      chunkSize: s.chunk_size,
      totalChunks: s.total_chunks,
      receivedChunks: s.received_chunks,
      status: s.status,
      expiresAt: s.expires_at,
    };
  }

  /** Métadonnées d'une session d'envoi appartenant à l'appelant (sans contenu). */
  async getUploadSessionInfo(
    appSlug: string,
    ownerId: string,
    uploadId: string,
  ): Promise<{ path: string; spaceId: string | null; targetOwnerId: string | null }> {
    const res = await this.db.query<{
      path: string;
      space_id: string | null;
      target_owner_id: string | null;
    }>(
      `SELECT path, space_id, target_owner_id
       FROM stockez_core.upload_sessions
       WHERE id = $1 AND app_slug = $2 AND owner_id = $3`,
      [uploadId, appSlug, ownerId],
    );
    const s = res.rows[0];
    if (!s) throw new FileServiceError(404, 'UPLOAD_NOT_FOUND', 'Session d’envoi introuvable');
    return { path: s.path, spaceId: s.space_id, targetOwnerId: s.target_owner_id };
  }

  async completeChunkedUpload(
    appSlug: string,
    ownerId: string,
    uploadId: string,
    actorId?: string,
  ): Promise<FileRecord> {
    const res = await this.db.query<{
      id: string;
      path: string;
      content_type: string;
      total_size: string;
      total_chunks: number;
      received_chunks: number[];
      expected_sha256: string | null;
      expected_version: string | null;
      device_id: string | null;
      status: string;
      space_id: string | null;
      target_owner_id: string | null;
    }>(
      `SELECT id, path, content_type, total_size::text, total_chunks, received_chunks,
              expected_sha256, expected_version::text, device_id, status, space_id, target_owner_id
       FROM stockez_core.upload_sessions
       WHERE id = $1 AND app_slug = $2 AND owner_id = $3`,
      [uploadId, appSlug, ownerId],
    );
    const s = res.rows[0];
    if (!s || s.status !== 'open') {
      throw new FileServiceError(404, 'UPLOAD_NOT_FOUND', 'Session d’envoi introuvable ou déjà terminée');
    }
    // Session ouverte par un éditeur dans un espace partagé : le fichier appartient
    // au propriétaire de l'espace, l'appelant n'est que l'auteur (updated_by).
    if (s.space_id && s.target_owner_id) {
      actorId = actorId ?? ownerId;
      ownerId = s.target_owner_id;
    }
    if (s.received_chunks.length !== s.total_chunks) {
      throw new FileServiceError(400, 'INCOMPLETE_UPLOAD', 'Tous les morceaux n’ont pas été reçus', {
        received: s.received_chunks.length,
        expected: s.total_chunks,
      });
    }

    const existingRes = await this.db.query<FileRow>(
      `SELECT * FROM stockez_core.files
       WHERE app_slug = $1 AND owner_id = $2 AND path = $3 AND trashed_at IS NULL`,
      [appSlug, ownerId, s.path],
    );
    const existing = existingRes.rows[0];
    const currentVersion = existing ? Number(existing.version) : 0;
    const expectedVersion = s.expected_version !== null ? Number(s.expected_version) : undefined;
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new FileServiceError(409, 'VERSION_CONFLICT', 'Conflit de version sur ce fichier', {
        currentVersion,
      });
    }

    const fileId = existing?.id ?? randomUUID();
    const nextVersion = currentVersion + 1;
    const destKey = this.makeBlobKey(ownerId, appSlug, fileId, nextVersion, uploadId.replace(/-/g, ''));
    const assembled = await this.blobs.assembleChunks(uploadId, s.total_chunks, destKey);

    if (s.expected_sha256 && assembled.sha256 !== s.expected_sha256.toLowerCase()) {
      await this.blobs.delete(destKey).catch(() => undefined);
      throw new FileServiceError(422, 'CHECKSUM_MISMATCH', 'Empreinte SHA-256 non conforme', {
        expected: s.expected_sha256,
        actual: assembled.sha256,
      });
    }

    const saved = await this.db.transaction(async (tx) => {
      let row: FileRow;
      if (existing) {
        const up = await tx.query<FileRow>(
          `UPDATE stockez_core.files
           SET size_bytes = $2, sha256 = $3, content_type = $4, blob_key = $5,
               version = $6, device_id = $7, updated_at = now(), updated_by = $8
           WHERE id = $1
           RETURNING *`,
          [
            existing.id,
            assembled.sizeBytes,
            assembled.sha256,
            s.content_type,
            destKey,
            nextVersion,
            s.device_id,
            actorId ?? ownerId,
          ],
        );
        row = up.rows[0];
      } else {
        const ins = await tx.query<FileRow>(
          `INSERT INTO stockez_core.files
             (id, app_slug, owner_id, path, size_bytes, sha256, content_type, blob_key, version, device_id, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            fileId,
            appSlug,
            ownerId,
            s.path,
            assembled.sizeBytes,
            assembled.sha256,
            s.content_type,
            destKey,
            nextVersion,
            s.device_id,
            actorId ?? ownerId,
          ],
        );
        row = ins.rows[0];
      }
      await tx.query(
        `UPDATE stockez_core.upload_sessions SET status = 'completed', updated_at = now() WHERE id = $1`,
        [uploadId],
      );
      await this.hub.recordAndPublish(tx, {
        appSlug,
        ownerId,
        entityType: 'file',
        collectionOrPath: s.path,
        entityId: row.id,
        op: 'upsert',
        version: nextVersion,
        payload: {
          sizeBytes: assembled.sizeBytes,
          sha256: assembled.sha256,
          path: s.path,
          updatedBy: actorId ?? ownerId,
        },
      });
      return row;
    });

    return toRecord(saved);
  }

  async list(input: {
    appSlug: string;
    ownerId: string;
    prefix?: string;
    includeTrashed?: boolean;
    limit?: number;
    offset?: number;
  }) {
    const limit = Math.min(500, Math.max(1, input.limit ?? 100));
    const offset = Math.max(0, input.offset ?? 0);
    const where = ['app_slug = $1', 'owner_id = $2'];
    const params: unknown[] = [input.appSlug, input.ownerId];

    if (!input.includeTrashed) where.push('trashed_at IS NULL');
    if (input.prefix) {
      const cleanPrefix = input.prefix.replace(/^\/+/, '');
      params.push(`${cleanPrefix}%`);
      where.push(`path LIKE $${params.length}`);
    }

    params.push(limit, offset);
    const res = await this.db.query<FileRow>(
      `SELECT * FROM stockez_core.files
       WHERE ${where.join(' AND ')}
       ORDER BY path ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return {
      items: res.rows.map(toRecord),
      limit,
      offset,
      hasMore: res.rows.length === limit,
    };
  }

  async getById(
    appSlug: string,
    ownerId: string,
    fileId: string,
  ): Promise<{ record: FileRecord; blobKey: string } | null> {
    const res = await this.db.query<FileRow>(
      'SELECT * FROM stockez_core.files WHERE id = $1 AND app_slug = $2 AND owner_id = $3',
      [fileId, appSlug, ownerId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return { record: toRecord(row), blobKey: row.blob_key };
  }

  async getStreamById(appSlug: string, ownerId: string, fileId: string) {
    const found = await this.getById(appSlug, ownerId, fileId);
    if (!found || found.record.trashedAt) {
      throw new FileServiceError(404, 'NOT_FOUND', 'Fichier introuvable');
    }
    const { stream, sizeBytes } = await this.blobs.getStream(found.blobKey);
    return { record: found.record, stream, sizeBytes: sizeBytes ?? found.record.sizeBytes };
  }

  async move(input: {
    appSlug: string;
    ownerId: string;
    fileId: string;
    newPath: string;
    expectedVersion?: number;
    actorId?: string;
  }): Promise<FileRecord> {
    const newPath = normalizeFilePath(input.newPath);
    return this.db.transaction(async (tx) => {
      const currentRes = await tx.query<FileRow>(
        'SELECT * FROM stockez_core.files WHERE id = $1 AND app_slug = $2 AND owner_id = $3 FOR UPDATE',
        [input.fileId, input.appSlug, input.ownerId],
      );
      const current = currentRes.rows[0];
      if (!current || current.trashed_at) {
        throw new FileServiceError(404, 'NOT_FOUND', 'Fichier introuvable');
      }
      const currentVersion = Number(current.version);
      if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
        throw new FileServiceError(409, 'VERSION_CONFLICT', 'Conflit de version', { currentVersion });
      }
      const clash = await tx.query<{ id: string }>(
        `SELECT id FROM stockez_core.files
         WHERE app_slug = $1 AND owner_id = $2 AND path = $3 AND trashed_at IS NULL AND id <> $4`,
        [input.appSlug, input.ownerId, newPath, input.fileId],
      );
      if (clash.rowCount > 0) {
        throw new FileServiceError(409, 'PATH_EXISTS', 'Un fichier existe déjà à cet emplacement');
      }
      const nextVersion = currentVersion + 1;
      const updated = await tx.query<FileRow>(
        `UPDATE stockez_core.files
         SET path = $2, version = $3, updated_at = now(), updated_by = $4
         WHERE id = $1
         RETURNING *`,
        [input.fileId, newPath, nextVersion, input.actorId ?? input.ownerId],
      );
      await this.hub.recordAndPublish(tx, {
        appSlug: input.appSlug,
        ownerId: input.ownerId,
        entityType: 'file',
        collectionOrPath: newPath,
        entityId: input.fileId,
        op: 'move',
        version: nextVersion,
        payload: { fromPath: current.path, toPath: newPath, updatedBy: input.actorId ?? input.ownerId },
      });
      return toRecord(updated.rows[0]);
    });
  }

  async trash(appSlug: string, ownerId: string, fileId: string, actorId?: string): Promise<FileRecord> {
    return this.db.transaction(async (tx) => {
      const currentRes = await tx.query<FileRow>(
        'SELECT * FROM stockez_core.files WHERE id = $1 AND app_slug = $2 AND owner_id = $3 FOR UPDATE',
        [fileId, appSlug, ownerId],
      );
      const current = currentRes.rows[0];
      if (!current || current.trashed_at) {
        throw new FileServiceError(404, 'NOT_FOUND', 'Fichier introuvable');
      }
      const nextVersion = Number(current.version) + 1;
      const updated = await tx.query<FileRow>(
        `UPDATE stockez_core.files
         SET trashed_at = now(), version = $2, updated_at = now(), updated_by = $3
         WHERE id = $1
         RETURNING *`,
        [fileId, nextVersion, actorId ?? ownerId],
      );
      await this.hub.recordAndPublish(tx, {
        appSlug,
        ownerId,
        entityType: 'file',
        collectionOrPath: current.path,
        entityId: fileId,
        op: 'trash',
        version: nextVersion,
        payload: { path: current.path, updatedBy: actorId ?? ownerId },
      });
      return toRecord(updated.rows[0]);
    });
  }

  async restore(appSlug: string, ownerId: string, fileId: string, actorId?: string): Promise<FileRecord> {
    return this.db.transaction(async (tx) => {
      const currentRes = await tx.query<FileRow>(
        'SELECT * FROM stockez_core.files WHERE id = $1 AND app_slug = $2 AND owner_id = $3 FOR UPDATE',
        [fileId, appSlug, ownerId],
      );
      const current = currentRes.rows[0];
      if (!current || !current.trashed_at) {
        throw new FileServiceError(404, 'NOT_FOUND', 'Fichier introuvable dans la corbeille');
      }
      const clash = await tx.query<{ id: string }>(
        `SELECT id FROM stockez_core.files
         WHERE app_slug = $1 AND owner_id = $2 AND path = $3 AND trashed_at IS NULL`,
        [appSlug, ownerId, current.path],
      );
      if (clash.rowCount > 0) {
        throw new FileServiceError(409, 'PATH_EXISTS', 'Un fichier actif occupe déjà ce chemin');
      }
      const nextVersion = Number(current.version) + 1;
      const updated = await tx.query<FileRow>(
        `UPDATE stockez_core.files
         SET trashed_at = NULL, version = $2, updated_at = now(), updated_by = $3
         WHERE id = $1
         RETURNING *`,
        [fileId, nextVersion, actorId ?? ownerId],
      );
      await this.hub.recordAndPublish(tx, {
        appSlug,
        ownerId,
        entityType: 'file',
        collectionOrPath: current.path,
        entityId: fileId,
        op: 'restore',
        version: nextVersion,
        payload: { path: current.path, updatedBy: actorId ?? ownerId },
      });
      return toRecord(updated.rows[0]);
    });
  }

  async purgeExpiredTrash(retentionDays: number, ownerId?: string): Promise<number> {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const res = ownerId
      ? await this.db.query<{ id: string; blob_key: string }>(
          `DELETE FROM stockez_core.files
           WHERE owner_id = $1 AND trashed_at IS NOT NULL AND trashed_at < $2::timestamptz
           RETURNING id, blob_key`,
          [ownerId, cutoff],
        )
      : await this.db.query<{ id: string; blob_key: string }>(
          `DELETE FROM stockez_core.files
           WHERE trashed_at IS NOT NULL AND trashed_at < $1::timestamptz
           RETURNING id, blob_key`,
          [cutoff],
        );

    for (const row of res.rows) {
      await this.blobs.delete(row.blob_key).catch(() => undefined);
    }
    return res.rowCount;
  }
}
