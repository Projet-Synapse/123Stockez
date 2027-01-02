import type { AuthContext } from '../auth/middleware.js';
import type { DbQueryExecutor } from '../db/client.js';

export type SpaceRole = 'owner' | 'editor' | 'viewer';

export interface SpaceRow {
  id: string;
  app_slug: string;
  owner_id: string;
  name: string;
  path_prefix: string;
  created_at: string;
  updated_at: string;
}

export interface SpaceAccess {
  space: SpaceRow;
  role: SpaceRole;
  canWrite: boolean;
}

/** Normalise un préfixe d'espace (mêmes règles que les chemins de fichiers). */
export function normalizeSpacePrefix(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  if (!cleaned || cleaned.length > 512 || cleaned.includes('\0')) {
    throw new Error('INVALID_PREFIX');
  }
  const parts = cleaned.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new Error('INVALID_PREFIX');
  }
  return parts.join('/');
}

/** Appartenance d'un chemin à un préfixe, sur frontière de dossier. */
export function pathInPrefix(path: string, prefix: string): boolean {
  const p = path.replace(/^\/+/, '');
  return p === prefix || p.startsWith(`${prefix}/`);
}

/**
 * Un jeton `stk_` restreint à un préfixe de chemin reste restreint :
 * - fichiers : le chemin doit commencer par le préfixe du jeton (règle existante) ;
 * - gestion et enregistrements d'un espace : le préfixe de l'espace doit être
 *   contenu dans le préfixe du jeton (frontière de dossier).
 */
export function tokenAllowsFilePath(auth: AuthContext, path: string): boolean {
  if (auth.authKind !== 'api_token' || !auth.pathPrefix) return true;
  return path.replace(/^\/+/, '').startsWith(auth.pathPrefix.replace(/^\/+/, ''));
}

export function tokenCoversSpace(auth: AuthContext, spacePrefix: string): boolean {
  if (auth.authKind !== 'api_token' || !auth.pathPrefix) return true;
  const tokenPrefix = auth.pathPrefix.replace(/^\/+/, '').replace(/\/+$/, '');
  return pathInPrefix(spacePrefix, tokenPrefix);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/**
 * Résout l'accès d'un utilisateur à un espace. Renvoie null si l'espace
 * n'existe pas dans cette application ou si l'utilisateur n'en est ni
 * propriétaire ni membre (révocation prise en compte immédiatement).
 */
export async function resolveSpaceAccess(
  db: DbQueryExecutor,
  appSlug: string,
  spaceId: string,
  userId: string,
): Promise<SpaceAccess | null> {
  if (!isUuid(spaceId)) return null;
  const res = await db.query<SpaceRow & { member_role: 'editor' | 'viewer' | null }>(
    `SELECT s.id, s.app_slug, s.owner_id, s.name, s.path_prefix, s.created_at, s.updated_at,
            m.role AS member_role
     FROM stockez_core.spaces s
     LEFT JOIN stockez_core.space_members m ON m.space_id = s.id AND m.user_id = $3
     WHERE s.id = $1 AND s.app_slug = $2`,
    [spaceId, appSlug, userId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const { member_role: memberRole, ...space } = row;
  if (space.owner_id === userId) return { space, role: 'owner', canWrite: true };
  if (memberRole === 'editor') return { space, role: 'editor', canWrite: true };
  if (memberRole === 'viewer') return { space, role: 'viewer', canWrite: false };
  return null;
}

export function serializeSpace(space: SpaceRow, role: SpaceRole) {
  return {
    id: space.id,
    appSlug: space.app_slug,
    ownerId: space.owner_id,
    name: space.name,
    pathPrefix: space.path_prefix,
    role,
    canWrite: role !== 'viewer',
    createdAt: space.created_at,
    updatedAt: space.updated_at,
  };
}
