// Database PostgreSQL Adapter
import { DatabaseAdapter, DatabaseTransaction } from '../../../types/database.js';
import { createFrameworkLogger } from '../../logger/index.js';
import { importDriver, tlsSocketOptions } from './driver-support.js';
import { PostgresJsPool } from './postgres-js.js';
import {
  quoteIdentifier as qi,
  quoteColumns,
  buildSetClause,
  buildWhereClause,
} from './sql-safety.js';

interface PostgreSQLConfig {
  /**
   * The package that talks to the server: `pg`, or `postgres` (postgres.js,
   * version 4). Left out, it is `pg` where that is installed and `postgres`
   * otherwise.
   */
  driver?: 'pg' | 'postgres';
  /**
   * With `postgres`: whether statements that come again are prepared on the
   * server. Left out, they are, unless there is a connection pooler in between.
   * `true` for a pooler that supports it: one in session mode, or PgBouncer with
   * `max_prepared_statements`.
   */
  prepare?: boolean;
  /**
   * With `postgres`: when every connection is busy, send further queries down the
   * busy ones without waiting for the answers (default false). It saves the most
   * CPU time, and a quick query may have to wait behind a slow one.
   */
  pipeline?: boolean;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  connectionLimit?: number;
  ssl?:
    | {
        rejectUnauthorized?: boolean;
        ca?: string;
        cert?: string;
        key?: string;
        passphrase?: string;
        servername?: string;
        checkServerIdentity?: boolean;
      }
    | boolean;
}

const NO_PG = 'pg package is required for PostgreSQL adapter. Install it with: npm install pg';

/** The driver to use, as its name and its module. */
async function loadDriver(wanted: PostgreSQLConfig['driver']): Promise<['pg' | 'postgres', any]> {
  if (wanted !== undefined && wanted !== 'pg' && wanted !== 'postgres') {
    throw new Error(`Unknown PostgreSQL driver "${wanted}". Use 'pg' or 'postgres'.`);
  }
  if (wanted === 'pg') return ['pg', await importDriver('pg', NO_PG)];
  if (wanted === 'postgres') {
    return [
      'postgres',
      await importDriver(
        'postgres',
        'postgres package is required for PostgreSQL adapter with driver: "postgres". Install it with: npm install postgres'
      ),
    ];
  }
  const neither = `${NO_PG} (or use the other driver: npm install postgres)`;
  try {
    return ['pg', await importDriver('pg', neither)];
  } catch (error) {
    // Only a package that is not there is passed over, not one that fails to load
    if (!(error instanceof Error) || error.message !== neither) throw error;
    return ['postgres', await importDriver('postgres', neither)];
  }
}

export class PostgreSQLAdapter implements DatabaseAdapter {
  private pool: any;
  private logger = createFrameworkLogger('PostgreSQL');
  private initPromise: Promise<void>;

  constructor(config: PostgreSQLConfig) {
    this.initPromise = this.initialize(config);
  }

  private async initialize(config: PostgreSQLConfig): Promise<void> {
    const [name, driver] = await loadDriver(config.driver);
    if (name === 'postgres') {
      this.pool = new PostgresJsPool(driver.default, config, this.logger);
      this.logger.info('PostgreSQL adapter initialized', 'PostgreSQL', { driver: 'postgres' });
      return;
    }

    const { Pool } = driver.default;
    this.pool = new Pool({
      host: config.host || 'localhost',
      port: config.port || 5432,
      user: config.user || 'postgres',
      password: config.password || '',
      database: config.database || 'moro_app',
      max: config.connectionLimit || 10,
      ssl: typeof config.ssl === 'object' ? tlsSocketOptions(config.ssl) : config.ssl || false,
    });

    // `pg` reports a connection that is lost between two statements of a
    // transaction as an event of the client, and an 'error' that nobody listens to
    // ends the process. The transaction learns of it from its next statement.
    this.pool.on('connect', (client: any) => client.on('error', () => {}));

    this.pool.on('error', (err: Error) => {
      this.logger.error('PostgreSQL pool error', 'Pool', {
        error: err.message,
      });
    });

    this.logger.info('PostgreSQL adapter initialized', 'PostgreSQL');
  }

  async connect(): Promise<void> {
    await this.initPromise;
    try {
      const client = await this.pool.connect();
      client.release();
      this.logger.info('PostgreSQL connection established', 'Connection');
    } catch (error) {
      this.logger.error('PostgreSQL connection failed', 'Connection', {
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async disconnect(): Promise<void> {
    await this.initPromise;
    await this.pool.end();
  }

  /** The driver's own object: a `pg` Pool, or the `sql` function of `postgres`. */
  async getPool() {
    await this.initPromise;
    return this.pool instanceof PostgresJsPool ? this.pool.share() : this.pool;
  }

  async query<T = any>(sql: string, params?: any[]): Promise<T[]> {
    await this.initPromise;
    const result = await this.pool.query(sql, params);
    return result.rows as T[];
  }

  async queryOne<T = any>(sql: string, params?: any[]): Promise<T | null> {
    const results = await this.query<T>(sql, params);
    return results[0] ?? null;
  }

  async insert<T = any>(table: string, data: Record<string, any>): Promise<T> {
    await this.initPromise;
    const keys = Object.keys(data);
    const values = Object.values(data);
    const placeholders = keys.map((_, index) => `$${index + 1}`).join(', ');

    const sql = `INSERT INTO ${qi(table)} (${quoteColumns(keys, qi)}) VALUES (${placeholders}) RETURNING *`;
    const result = await this.pool.query(sql, values);

    return result.rows[0] as T;
  }

  async update<T = any>(
    table: string,
    data: Record<string, any>,
    where: Record<string, any>
  ): Promise<T> {
    await this.initPromise;
    const dataKeys = Object.keys(data);
    const dataValues = Object.values(data);
    const whereKeys = Object.keys(where);
    const whereValues = Object.values(where);

    const setClause = buildSetClause(dataKeys, qi, 'dollar');
    const whereClause = buildWhereClause(whereKeys, qi, 'dollar', dataKeys.length + 1);

    const sql = `UPDATE ${qi(table)} SET ${setClause} WHERE ${whereClause} RETURNING *`;
    const params = [...dataValues, ...whereValues];

    const result = await this.pool.query(sql, params);
    return result.rows[0] as T;
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    await this.initPromise;
    const whereKeys = Object.keys(where);
    const whereValues = Object.values(where);
    const whereClause = buildWhereClause(whereKeys, qi, 'dollar');

    const sql = `DELETE FROM ${qi(table)} WHERE ${whereClause}`;
    const result = await this.pool.query(sql, whereValues);

    return result.rowCount || 0;
  }

  async transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    await this.initPromise;
    const client = await this.pool.connect();
    let unusable: Error | undefined;

    try {
      await client.query('BEGIN');

      const transaction = new PostgreSQLTransaction(client);
      const result =
        this.pool instanceof PostgresJsPool
          ? await this.pool.during(() => callback(transaction))
          : await callback(transaction);

      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        // The connection is gone, and the transaction with it. What went wrong
        // first is what the caller has to know.
        unusable = rollbackError as Error;
      }
      throw error;
    } finally {
      if (unusable === undefined) client.release();
      else client.release(unusable);
    }
  }
}

class PostgreSQLTransaction implements DatabaseTransaction {
  constructor(private client: any) {}

  async query<T = any>(sql: string, params?: any[]): Promise<T[]> {
    const result = await this.client.query(sql, params);
    return result.rows as T[];
  }

  async queryOne<T = any>(sql: string, params?: any[]): Promise<T | null> {
    const results = await this.query<T>(sql, params);
    return results[0] ?? null;
  }

  async insert<T = any>(table: string, data: Record<string, any>): Promise<T> {
    const keys = Object.keys(data);
    const values = Object.values(data);
    const placeholders = keys.map((_, index) => `$${index + 1}`).join(', ');

    const sql = `INSERT INTO ${qi(table)} (${quoteColumns(keys, qi)}) VALUES (${placeholders}) RETURNING *`;
    const result = await this.client.query(sql, values);

    return result.rows[0] as T;
  }

  async update<T = any>(
    table: string,
    data: Record<string, any>,
    where: Record<string, any>
  ): Promise<T> {
    const dataKeys = Object.keys(data);
    const dataValues = Object.values(data);
    const whereKeys = Object.keys(where);
    const whereValues = Object.values(where);

    const setClause = buildSetClause(dataKeys, qi, 'dollar');
    const whereClause = buildWhereClause(whereKeys, qi, 'dollar', dataKeys.length + 1);

    const sql = `UPDATE ${qi(table)} SET ${setClause} WHERE ${whereClause} RETURNING *`;
    const params = [...dataValues, ...whereValues];

    const result = await this.client.query(sql, params);
    return result.rows[0] as T;
  }

  async delete(table: string, where: Record<string, any>): Promise<number> {
    const whereKeys = Object.keys(where);
    const whereValues = Object.values(where);
    const whereClause = buildWhereClause(whereKeys, qi, 'dollar');

    const sql = `DELETE FROM ${qi(table)} WHERE ${whereClause}`;
    const result = await this.client.query(sql, whereValues);

    return result.rowCount || 0;
  }

  async commit(): Promise<void> {
    await this.client.query('COMMIT');
  }

  async rollback(): Promise<void> {
    await this.client.query('ROLLBACK');
  }
}
