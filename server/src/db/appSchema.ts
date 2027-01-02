import type { DbQueryExecutor } from './client.js';

const APP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,38}$/;

export function isValidAppSlug(slug: string): boolean {
  return APP_SLUG_RE.test(slug);
}

export function schemaNameForApp(slug: string): string {
  if (!isValidAppSlug(slug)) {
    throw new Error(`Slug d'application invalide: ${slug}`);
  }
  return `app_${slug.replace(/-/g, '_')}`;
}

/**
 * Provisionne un schéma PostgreSQL isolé pour une application du réseau Synapse.
 * Chaque application dispose de sa propre table `records` (JSONB + versionnage
 * optimiste + soft-delete) et pourra ajouter ses propres tables SQL dédiées.
 */
export async function provisionAppSchema(db: DbQueryExecutor, slug: string): Promise<string> {
  const schema = schemaNameForApp(slug);
  // schema est validé par APP_SLUG_RE (uniquement [a-z0-9_]).
  await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS "${schema}".records (
      owner_id uuid NOT NULL REFERENCES stockez_core.users(id) ON DELETE CASCADE,
      collection text NOT NULL CHECK (collection ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
      id text NOT NULL CHECK (length(id) BETWEEN 1 AND 200),
      data jsonb NOT NULL DEFAULT '{}'::jsonb,
      version bigint NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      PRIMARY KEY (owner_id, collection, id)
    )
  `);
  // Traçabilité de l'auteur de la dernière modification (espaces partagés).
  await db.query(`
    ALTER TABLE "${schema}".records
      ADD COLUMN IF NOT EXISTS updated_by uuid REFERENCES stockez_core.users(id) ON DELETE SET NULL
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS "idx_${schema}_records_updated"
      ON "${schema}".records (owner_id, collection, updated_at DESC)
  `);
  await db.query(`
    CREATE INDEX IF NOT EXISTS "idx_${schema}_records_data_gin"
      ON "${schema}".records USING gin (data jsonb_path_ops)
  `);
  return schema;
}
