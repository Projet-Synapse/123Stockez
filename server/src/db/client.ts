import { Pool, type PoolClient, type QueryResult as PgQueryResult, type QueryResultRow } from 'pg';

export interface QueryResult<T extends QueryResultRow = QueryResultRow> {
  rows: T[];
  rowCount: number;
}

export interface DbQueryExecutor {
  query<T extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface DbClient extends DbQueryExecutor {
  transaction<T>(fn: (tx: DbQueryExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function normalizePgResult<T extends QueryResultRow>(
  res: PgQueryResult<T> | Array<PgQueryResult<T>>,
): QueryResult<T> {
  const last = Array.isArray(res) ? res[res.length - 1] : res;
  const rows = last?.rows ?? [];
  return { rows, rowCount: last?.rowCount ?? rows.length };
}

export class PgDbClient implements DbClient {
  private readonly pool: Pool;

  constructor(connectionString: string, maxConnections = 20) {
    this.pool = new Pool({
      connectionString,
      max: maxConnections,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
  }

  async query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    const res = await this.pool.query<T>(text, params);
    return normalizePgResult(res);
  }

  async transaction<T>(fn: (tx: DbQueryExecutor) => Promise<T>): Promise<T> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx: DbQueryExecutor = {
        async query<R extends QueryResultRow = QueryResultRow>(
          text: string,
          params: unknown[] = [],
        ): Promise<QueryResult<R>> {
          const res = await client.query<R>(text, params);
          return normalizePgResult(res);
        },
      };
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
