import { isValidAppSlug, provisionAppSchema, schemaNameForApp } from '../db/appSchema.js';
import type { DbClient } from '../db/client.js';

export interface AppRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  schema_name: string;
  quota_bytes: number | null;
  created_at: string;
}

export const SYNAPSE_DEFAULT_APPS: Array<{ slug: string; name: string; description: string }> = [
  {
    slug: '123ecriture',
    name: '123Écriture',
    description: 'Coffres d’écriture, notes, cartes et pièces jointes',
  },
  { slug: '123creez', name: '123Créez', description: 'Toiles de dessin, dossiers et tuiles pixel' },
  { slug: '123promptez', name: '123Promptez', description: 'Espaces de travail, prompts, profils IA et RP' },
  { slug: '123cuisine', name: '123Cuisine', description: 'Recettes, menus, listes de courses et photos' },
  {
    slug: '123stockez',
    name: '123Stockez',
    description: 'Hub de stockage personnel et fichiers des appareils',
  },
  { slug: '123musique', name: '123Musique', description: 'Bibliothèque audio et playlists' },
];

export class AppRegistryService {
  constructor(private readonly db: DbClient) {}

  async list(): Promise<AppRecord[]> {
    const res = await this.db.query<AppRecord>(
      `SELECT id, slug, name, description, schema_name, quota_bytes::bigint AS quota_bytes, created_at
       FROM stockez_core.apps
       ORDER BY slug ASC`,
    );
    return res.rows.map((r) => ({
      ...r,
      quota_bytes: r.quota_bytes !== null ? Number(r.quota_bytes) : null,
    }));
  }

  async getBySlug(slug: string): Promise<AppRecord | null> {
    if (!isValidAppSlug(slug)) return null;
    const res = await this.db.query<AppRecord>(
      `SELECT id, slug, name, description, schema_name, quota_bytes::bigint AS quota_bytes, created_at
       FROM stockez_core.apps
       WHERE slug = $1`,
      [slug],
    );
    const row = res.rows[0];
    if (!row) return null;
    return { ...row, quota_bytes: row.quota_bytes !== null ? Number(row.quota_bytes) : null };
  }

  async create(input: {
    slug: string;
    name: string;
    description?: string;
    quotaBytes?: number | null;
  }): Promise<AppRecord> {
    const slug = input.slug.trim().toLowerCase();
    const schemaName = schemaNameForApp(slug);

    return this.db.transaction(async (tx) => {
      await provisionAppSchema(tx, slug);
      const res = await tx.query<AppRecord>(
        `INSERT INTO stockez_core.apps (slug, name, description, schema_name, quota_bytes)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, slug, name, description, schema_name, quota_bytes::bigint AS quota_bytes, created_at`,
        [slug, input.name.trim(), input.description?.trim() ?? '', schemaName, input.quotaBytes ?? null],
      );
      const row = res.rows[0];
      return { ...row, quota_bytes: row.quota_bytes !== null ? Number(row.quota_bytes) : null };
    });
  }

  async seedSynapseDefaults(): Promise<AppRecord[]> {
    const created: AppRecord[] = [];
    for (const def of SYNAPSE_DEFAULT_APPS) {
      const existing = await this.getBySlug(def.slug);
      if (!existing) {
        created.push(await this.create(def));
      }
    }
    return created;
  }

  async getUsageForUser(
    slug: string,
    userId: string,
  ): Promise<{
    fileCount: number;
    fileBytes: number;
    trashedCount: number;
    recordCount: number;
  }> {
    const appRow = await this.getBySlug(slug);
    if (!appRow) {
      throw new Error(`Application inconnue: ${slug}`);
    }
    const [filesRes, recRes] = await Promise.all([
      this.db.query<{ live_cnt: string; live_bytes: string; trash_cnt: string }>(
        `SELECT
           count(*) FILTER (WHERE trashed_at IS NULL)::text AS live_cnt,
           coalesce(sum(size_bytes) FILTER (WHERE trashed_at IS NULL), 0)::text AS live_bytes,
           count(*) FILTER (WHERE trashed_at IS NOT NULL)::text AS trash_cnt
         FROM stockez_core.files
         WHERE app_slug = $1 AND owner_id = $2`,
        [slug, userId],
      ),
      this.db.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
         FROM "${appRow.schema_name}".records
         WHERE owner_id = $1 AND deleted_at IS NULL`,
        [userId],
      ),
    ]);
    return {
      fileCount: Number(filesRes.rows[0]?.live_cnt ?? '0'),
      fileBytes: Number(filesRes.rows[0]?.live_bytes ?? '0'),
      trashedCount: Number(filesRes.rows[0]?.trash_cnt ?? '0'),
      recordCount: Number(recRes.rows[0]?.cnt ?? '0'),
    };
  }
}
