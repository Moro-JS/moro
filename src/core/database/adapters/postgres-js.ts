// The PostgreSQL adapter on the `postgres` package (postgres.js, version 4)
// instead of `pg`.
//
// The adapter makes three calls of a `pg` Pool: query(), connect() for a
// transaction, and end(). They are here with what the adapter, and the apps on
// it, know from `pg`: the values (postgres-js-types.ts), the fields of an error,
// and a pool that lets go of idle connections.
//
// Version 3 is refused. A query that it is given just after a connection failed is
// never answered, a result can lack its rows after one was cut, and it needs as
// much CPU as `pg`.
import { AsyncLocalStorage } from 'async_hooks';
import type { createFrameworkLogger } from '../../logger/index.js';
import { tlsSocketOptions } from './driver-support.js';
import { RESULT_PARSERS, RESULT_TYPES, toParameter, writeBytes } from './postgres-js-types.js';

type Logger = ReturnType<typeof createFrameworkLogger>;

export interface PostgresJsConfig {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  connectionLimit?: number;
  ssl?: object | boolean;
  prepare?: boolean;
  pipeline?: boolean;
}

/** What the adapter reads of a `pg` result. */
export interface QueryResult {
  rows: any[];
  rowCount: number | null;
}

/** What the adapter uses of a `pg` client. */
export interface PostgresJsClient {
  query(text: string, values?: unknown[]): Promise<QueryResult>;
  release(): void;
}

/** An idle connection is closed after as long as `pg` keeps one. */
const IDLE_SECONDS = 10;
/** The longest wait before a server that is gone is tried again; the driver's is 20 s. */
const MAX_RETRY_SECONDS = 1;
const MAX_PREPARED = 500;

/** Set for what the callback of a transaction does. */
const transactions = new AsyncLocalStorage<boolean>();

/**
 * Which statements are worth preparing.
 *
 * A prepared statement stays on the server, once per connection, for as long as
 * the connection lives. That pays for a text that comes again. An app that
 * writes values into its SQL would leave one behind with every query, so a text
 * is prepared the second time it is seen, and only so many of them are.
 */
export class PreparedTexts {
  private readonly prepared = new Set<string>();
  private readonly seen = new Set<string>();

  constructor(private readonly max = MAX_PREPARED) {}

  isWorthIt(text: string): boolean {
    if (this.prepared.has(text)) return true;
    if (this.prepared.size >= this.max) return false;
    if (this.seen.delete(text)) {
      this.prepared.add(text);
      return true;
    }
    if (this.seen.size >= this.max) this.seen.clear();
    this.seen.add(text);
    return false;
  }
}

export class PostgresJsPool {
  private readonly sql: any;
  private readonly pipelines: boolean;
  private shared = false;
  private readonly texts = new PreparedTexts();
  /** Whether statements are prepared; undefined as long as that is not known. */
  private prepares: boolean | undefined;
  private asking = false;

  constructor(
    postgres: (options: object) => any,
    config: PostgresJsConfig,
    private readonly logger: Logger
  ) {
    const host = config.host || 'localhost';
    const port = config.port || 5432;
    this.prepares = config.prepare;
    this.pipelines = config.pipeline === true;
    this.sql = postgres({
      // Lists, or the driver looks for several servers, and ports, in the name:
      // an IPv6 address would be cut at a colon
      host: [host],
      port: [port],
      // A directory is where the server's Unix socket is, as with pg
      ...(host.startsWith('/') ? { path: `${host}/.s.PGSQL.${port}` } : {}),
      user: config.user || 'postgres',
      password: config.password || '',
      database: config.database || 'moro_app',
      max: config.connectionLimit || 10,
      ssl: typeof config.ssl === 'object' ? tlsSocketOptions(config.ssl) : config.ssl || false,
      idle_timeout: IDLE_SECONDS,
      backoff: (retries: number) => Math.min(2 ** retries / 100, MAX_RETRY_SECONDS),
      prepare: config.prepare !== false,
      // One query at a time on a connection, as with pg; the driver's default is 100
      ...(this.pipelines ? {} : { max_pipeline: 1 }),
      types: RESULT_TYPES,
      // pg gives arrays of an app's own types as text, so there is nothing to look up
      fetch_types: false,
      // The driver prints notices to the console unless told otherwise
      onnotice: (notice: { message?: string; severity?: string; code?: string }) =>
        logger.debug(`PostgreSQL notice: ${notice.message}`, 'Notice', {
          severity: notice.severity,
          code: notice.code,
        }),
      // There is a cause if the connection was lost, and none if it was closed
      onclose: (_id: number, error?: { cause?: { message?: string } }) => {
        if (error?.cause) {
          logger.error('PostgreSQL pool error', 'Pool', { error: error.cause.message });
        }
      },
    });
    // Neither version has connected to anything by now. batch() is new in version 4
    if (typeof this.sql.batch !== 'function') {
      throw new Error(
        'PostgreSQL adapter needs version 4 of the postgres package. Install it with: npm install postgres@4 (or use the other driver: npm install pg)'
      );
    }
    writeBytes(this.sql.options.serializers);
  }

  /**
   * The driver's own `sql`, for the app. Whoever gets it may change how it reads
   * values, as Drizzle does with dates, so from here on the adapter's queries bring
   * their own readers.
   */
  share(): any {
    this.shared = true;
    return this.sql;
  }

  query(text: string, values?: unknown[]): Promise<QueryResult> {
    return this.pipelines && transactions.getStore()
      ? this.queryAlone(text, values)
      : this.send(this.sql, text, values, false);
  }

  /** A query on a connection that nothing else is sent down meanwhile. */
  private async queryAlone(text: string, values?: unknown[]): Promise<QueryResult> {
    const client = await this.connect();
    try {
      return await client.query(text, values);
    } finally {
      client.release();
    }
  }

  /**
   * Runs the callback of a transaction. A query that it makes on the pool, and not
   * in its transaction, is not sent down a busy connection: what runs there may be
   * waiting for a lock of this very transaction, and neither would ever end.
   */
  during<T>(callback: () => Promise<T>): Promise<T> {
    return this.pipelines ? transactions.run(true, callback) : callback();
  }

  /** A connection of its own, for a transaction. */
  async connect(): Promise<PostgresJsClient> {
    const reserved = await this.sql.reserve();
    return {
      query: (text, values) => this.send(reserved, text, values, true),
      release: () => reserved.release(),
    };
  }

  /** Refuses new queries, and resolves when those that have been started are done. */
  end(): Promise<void> {
    return this.sql.end();
  }

  /** One statement on `sql`: the pool's, or that of a reserved connection. */
  private async send(
    sql: any,
    text: string,
    values: unknown[] | null | undefined,
    reserved: boolean
  ): Promise<QueryResult> {
    if (values !== undefined && values !== null && !Array.isArray(values)) {
      throw new TypeError('Query values must be an array');
    }
    // Without parameters it goes as it is, and may be several statements
    if (!values || values.length === 0) return this.run(sql.unsafe(text));

    const parameters = values.map(value => {
      const { value: written, type } = toParameter(value);
      return this.sql.typed(written, type);
    });
    // When a column is added to a table, a prepared `SELECT *` fails once on every
    // connection. The driver sends it again by itself, but not on a reserved one: a
    // transaction would have to start over.
    const prepare =
      this.prepares !== false &&
      !(reserved && text.includes('*')) &&
      this.texts.isWorthIt(text) &&
      this.canPrepare();
    try {
      return await this.run(sql.unsafe(text, parameters, { prepare }));
    } catch (error) {
      if (!prepare || !isUnknownStatement(error)) throw error;
      this.stopPreparing();
      // The statement was refused before it ran, so it can be sent again, but for a
      // transaction, which has failed with it
      if (reserved) throw error;
      return this.run(sql.unsafe(text, parameters, { prepare: false }));
    }
  }

  private async run(query: any): Promise<QueryResult> {
    try {
      return toQueryResult(await (this.shared ? query.parsers(RESULT_PARSERS) : query));
    } catch (error) {
      throw withPgFields(error);
    }
  }

  /** Yes only when it is known; the first time it is asked, the server is. */
  private canPrepare(): boolean {
    if (this.prepares === undefined && !this.asking) {
      this.asking = true;
      void this.lookForPooler().finally(() => (this.asking = false));
    }
    return this.prepares === true;
  }

  /**
   * A pooler in transaction mode (PgBouncer and others) gives every transaction
   * the next free server connection, and a prepared statement is then looked for
   * where it never was. It shows in the process id of the login: that is the
   * pooler's own, not the one of the server that answers.
   */
  private async lookForPooler(): Promise<void> {
    try {
      const answer = await this.sql.unsafe('SELECT pg_backend_pid() AS pid');
      if (this.prepares !== undefined) return;
      this.prepares = answer[0]?.pid === answer.state?.pid;
      if (!this.prepares) {
        this.logger.info(
          'There is a connection pooler before the PostgreSQL server, so statements are not prepared. Set `prepare: true` in the adapter options if the pooler supports it.',
          'PostgreSQL'
        );
      }
    } catch (error: any) {
      // Without an answer it is asked again with a later query, but for a server
      // that does not have the function
      if (error?.code === '42883') this.prepares = false;
    }
  }

  private stopPreparing(): void {
    if (this.prepares === false) return;
    this.prepares = false;
    this.logger.warn(
      'The PostgreSQL server does not know a statement that was prepared on it, as behind PgBouncer in transaction mode. Continuing without prepared statements; `prepare: false` in the adapter options has them off from the start.',
      'PostgreSQL'
    );
  }
}

/** `result` for the adapter; several statements at once give a list of them, as with pg. */
function toQueryResult(result: any): QueryResult {
  if (!('command' in result)) return result.map(toQueryResult);
  // A plain array: the driver's has more to it (count, columns, ...)
  const rows = new Array(result.length);
  for (let i = 0; i < rows.length; i++) rows[i] = result[i];
  return { rows, rowCount: result.count ?? null };
}

/** "prepared statement ... does not exist" and "... already exists" */
function isUnknownStatement(error: any): boolean {
  return error?.code === '26000' || error?.code === '42P05';
}

/** Names of the fields of a server error: the driver's, and those of `pg`. */
const PG_FIELDS = Object.entries({
  schema_name: 'schema',
  table_name: 'table',
  column_name: 'column',
  constraint_name: 'constraint',
  data_type_name: 'dataType',
  internal_position: 'internalPosition',
  internal_query: 'internalQuery',
});

/** The error itself, with the fields an app reads from a `pg` error as well. */
function withPgFields(error: any): any {
  if (error !== null && typeof error === 'object') {
    for (const [theirs, name] of PG_FIELDS) {
      if (error[theirs] !== undefined && error[name] === undefined) error[name] = error[theirs];
    }
  }
  return error;
}
