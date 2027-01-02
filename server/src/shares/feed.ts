import type { AuthContext } from '../auth/middleware.js';
import type { ChangeEvent } from '../changes/hub.js';
import type { DbQueryExecutor } from '../db/client.js';
import { pathInPrefix } from './access.js';

interface EventRow {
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
}

/**
 * Événements visibles par l'utilisateur : les siens, plus ceux des espaces
 * actuellement partagés avec lui (appartenance vérifiée à la lecture, donc
 * une révocation prend effet immédiatement, y compris pour l'historique).
 */
const VISIBLE_SQL = `(
  e.owner_id = $2
  OR EXISTS (
    SELECT 1
    FROM stockez_core.spaces s
    JOIN stockez_core.space_members m ON m.space_id = s.id AND m.user_id = $2
    WHERE s.app_slug = e.app_slug
      AND s.owner_id = e.owner_id
      AND (
        (e.entity_type = 'file' AND (
          stockez_core.path_in_prefix(e.collection_or_path, s.path_prefix)
          OR stockez_core.path_in_prefix(e.payload->>'fromPath', s.path_prefix)
        ))
        OR (e.entity_type = 'record' AND EXISTS (
          SELECT 1 FROM stockez_core.space_records sr
          WHERE sr.space_id = s.id AND sr.collection = e.collection_or_path AND sr.record_id = e.entity_id
        ))
      )
  )
)`;

function tokenPrefixOf(auth: AuthContext): string | null {
  if (auth.authKind !== 'api_token' || !auth.pathPrefix) return null;
  return auth.pathPrefix.replace(/^\/+/, '');
}

async function visibleSpacePrefixes(
  db: DbQueryExecutor,
  appSlug: string,
  userId: string,
  ownerId: string,
): Promise<string[]> {
  const res = await db.query<{ path_prefix: string }>(
    `SELECT s.path_prefix
     FROM stockez_core.spaces s
     JOIN stockez_core.space_members m ON m.space_id = s.id AND m.user_id = $3
     WHERE s.app_slug = $1 AND s.owner_id = $2`,
    [appSlug, ownerId, userId],
  );
  return res.rows.map((r) => r.path_prefix);
}

async function toVisibleEvent(
  db: DbQueryExecutor,
  auth: AuthContext,
  r: EventRow,
): Promise<ChangeEvent | null> {
  const prefix = tokenPrefixOf(auth);
  const payload: Record<string, unknown> = { ...r.payload };
  if (r.entity_type === 'record' && r.owner_id !== auth.userId && prefix) {
    // Jeton restreint à un préfixe : les enregistrements partagés ne sont visibles que si
    // l'espace qui les contient est entièrement couvert par ce préfixe.
    const attached = await db.query(
      `SELECT 1 FROM stockez_core.space_records sr
       JOIN stockez_core.spaces s ON s.id = sr.space_id
       JOIN stockez_core.space_members m ON m.space_id = s.id AND m.user_id = $1
       WHERE sr.app_slug = $2 AND sr.owner_id = $3 AND sr.collection = $4 AND sr.record_id = $5
         AND (s.path_prefix = $6 OR left(s.path_prefix, length($6) + 1) = $6 || '/')`,
      [auth.userId, r.app_slug, r.owner_id, r.collection_or_path, r.entity_id, prefix.replace(/\/+$/, '')],
    );
    if (attached.rows.length === 0) return null;
  }
  if (r.entity_type === 'file') {
    if (prefix) {
      const from = typeof payload.fromPath === 'string' ? payload.fromPath : null;
      const inToken = r.collection_or_path.startsWith(prefix) || (from !== null && from.startsWith(prefix));
      if (!inToken) return null;
    }
    if (r.owner_id !== auth.userId && r.op === 'move' && typeof payload.toPath === 'string') {
      // Ne pas révéler un chemin de destination situé hors des espaces partagés avec ce membre.
      const prefixes = await visibleSpacePrefixes(db, r.app_slug, auth.userId, r.owner_id);
      const to = payload.toPath;
      if (!prefixes.some((p) => pathInPrefix(to, p))) {
        payload.toPath = null;
        payload.leftSpace = true;
      }
    }
  }
  return {
    seq: Number(r.seq),
    appSlug: r.app_slug,
    ownerId: r.owner_id,
    entityType: r.entity_type,
    collectionOrPath: r.collection_or_path,
    entityId: r.entity_id,
    op: r.op,
    version: Number(r.version),
    payload,
    createdAt: r.created_at,
  };
}

const SELECT_EVENTS = `SELECT e.seq::text, e.app_slug, e.owner_id, e.entity_type, e.collection_or_path, e.entity_id,
              e.op, e.version::text, e.payload, e.created_at
       FROM stockez_core.change_events e`;

/**
 * Lit le flux incrémental. La pagination porte sur les lignes examinées :
 * `nextCursor` avance même si des événements ont été masqués par le préfixe du jeton.
 */
export async function readVisibleChanges(
  db: DbQueryExecutor,
  auth: AuthContext,
  appSlug: string,
  since: number,
  limit: number,
): Promise<{ events: ChangeEvent[]; nextCursor: number; hasMore: boolean }> {
  const res = await db.query<EventRow>(
    `${SELECT_EVENTS}
     WHERE e.app_slug = $1 AND e.seq > $3 AND ${VISIBLE_SQL}
     ORDER BY e.seq ASC
     LIMIT $4`,
    [appSlug, auth.userId, since, limit],
  );
  const events: ChangeEvent[] = [];
  for (const r of res.rows) {
    const ev = await toVisibleEvent(db, auth, r);
    if (ev) events.push(ev);
  }
  const nextCursor = res.rows.length > 0 ? Number(res.rows[res.rows.length - 1].seq) : since;
  return { events, nextCursor, hasMore: res.rows.length === limit };
}

/** Vérifie à l'instant de l'envoi SSE qu'un événement est toujours visible par l'abonné. */
export async function filterLiveEvent(
  db: DbQueryExecutor,
  auth: AuthContext,
  event: ChangeEvent,
): Promise<ChangeEvent | null> {
  const res = await db.query<EventRow>(
    `${SELECT_EVENTS}
     WHERE e.seq = $3 AND e.app_slug = $1 AND ${VISIBLE_SQL}`,
    [event.appSlug, auth.userId, event.seq],
  );
  const row = res.rows[0];
  if (!row) return null;
  return toVisibleEvent(db, auth, row);
}

/** Membres actuels susceptibles de voir cet événement (diffusion SSE). */
export async function listEventRecipients(db: DbQueryExecutor, event: ChangeEvent): Promise<string[]> {
  if (event.entityType === 'file') {
    const from = typeof event.payload.fromPath === 'string' ? event.payload.fromPath : null;
    const res = await db.query<{ user_id: string }>(
      `SELECT DISTINCT m.user_id
       FROM stockez_core.spaces s
       JOIN stockez_core.space_members m ON m.space_id = s.id
       WHERE s.app_slug = $1 AND s.owner_id = $2
         AND (stockez_core.path_in_prefix($3, s.path_prefix)
              OR ($4::text IS NOT NULL AND stockez_core.path_in_prefix($4, s.path_prefix)))`,
      [event.appSlug, event.ownerId, event.collectionOrPath, from],
    );
    return res.rows.map((r) => r.user_id);
  }
  const res = await db.query<{ user_id: string }>(
    `SELECT DISTINCT m.user_id
     FROM stockez_core.space_records sr
     JOIN stockez_core.spaces s ON s.id = sr.space_id
     JOIN stockez_core.space_members m ON m.space_id = s.id
     WHERE sr.app_slug = $1 AND sr.owner_id = $2 AND sr.collection = $3 AND sr.record_id = $4`,
    [event.appSlug, event.ownerId, event.collectionOrPath, event.entityId],
  );
  return res.rows.map((r) => r.user_id);
}
