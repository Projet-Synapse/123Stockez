import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DbClient } from './client.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

export async function runMigrations(
  db: DbClient,
  migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<string[]> {
  await db.query(`
    CREATE SCHEMA IF NOT EXISTS stockez_core;
    CREATE TABLE IF NOT EXISTS stockez_core.schema_migrations (
      version text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  const appliedRes = await db.query<{ version: string }>(
    'SELECT version FROM stockez_core.schema_migrations ORDER BY version',
  );
  const applied = new Set(appliedRes.rows.map((r) => r.version));

  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();

  const newlyApplied: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(join(migrationsDir, file), 'utf8');
    await db.transaction(async (tx) => {
      await tx.query(sql);
      await tx.query('INSERT INTO stockez_core.schema_migrations (version) VALUES ($1)', [file]);
    });
    newlyApplied.push(file);
  }
  return newlyApplied;
}
