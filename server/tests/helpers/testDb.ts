import { PGlite } from '@electric-sql/pglite';
import type { QueryResultRow } from 'pg';
import { PgDbClient, type DbClient, type DbQueryExecutor, type QueryResult } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';

class PGliteDbClient implements DbClient {
  constructor(private readonly pg: PGlite) {}

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    if (params.length === 0 && text.includes(';')) {
      const results = await this.pg.exec(text);
      const last = results[results.length - 1];
      return {
        rows: (last?.rows ?? []) as T[],
        rowCount: last?.affectedRows ?? last?.rows.length ?? 0,
      };
    }
    const res = await this.pg.query<T>(text, params);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  }

  async transaction<T>(fn: (tx: DbQueryExecutor) => Promise<T>): Promise<T> {
    return this.pg.transaction(async (pgTx) => {
      const tx: DbQueryExecutor = {
        async query<R extends QueryResultRow = QueryResultRow>(
          text: string,
          params: unknown[] = [],
        ): Promise<QueryResult<R>> {
          if (params.length === 0 && text.includes(';')) {
            const results = await pgTx.exec(text);
            const last = results[results.length - 1];
            return {
              rows: (last?.rows ?? []) as R[],
              rowCount: last?.affectedRows ?? last?.rows.length ?? 0,
            };
          }
          const res = await pgTx.query<R>(text, params);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
      };
      return fn(tx);
    });
  }

  async close(): Promise<void> {
    await this.pg.close();
  }
}

export async function createTestDb(): Promise<{ db: DbClient; backend: 'postgres' | 'pglite' }> {
  if (process.env.DATABASE_URL) {
    const db = new PgDbClient(process.env.DATABASE_URL, 10);
    // Nettoyage propre entre suites de tests en CI / Docker
    const schemas = await db.query<{ nspname: string }>(
      "SELECT nspname FROM pg_namespace WHERE nspname = 'stockez_core' OR nspname LIKE 'app_%'",
    );
    for (const s of schemas.rows) {
      await db.query(`DROP SCHEMA IF EXISTS "${s.nspname}" CASCADE`);
    }
    await runMigrations(db);
    return { db, backend: 'postgres' };
  }

  const pg = new PGlite();
  await pg.waitReady;
  const db = new PGliteDbClient(pg);
  await runMigrations(db);
  return { db, backend: 'pglite' };
}
