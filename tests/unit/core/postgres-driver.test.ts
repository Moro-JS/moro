// The PostgreSQL adapter and its two drivers, `pg` and `postgres`: which one it
// takes, what it hands to it, and how statements, transactions and errors go
// through. The drivers are stand-ins (tests/fixtures/database-drivers-fake); the
// real ones run in tests/integration/postgres-drivers.test.ts.
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  jest,
} from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PostgreSQLAdapter } from '../../../src/core/database/adapters/postgresql.js';
import { PreparedTexts } from '../../../src/core/database/adapters/postgres-js.js';
import { RESULT_PARSERS } from '../../../src/core/database/adapters/postgres-js-types.js';
import * as packageUtils from '../../../src/core/utilities/package-utils.js';
import { logger as globalLogger } from '../../../src/core/logger/index.js';

const FIXTURES = path.resolve(__dirname, '../../fixtures/database-drivers-fake');
/** What the stand-in says the server process of the login is. */
const LOGIN_PID = 4711;

interface Statement {
  connection: 'pool' | number;
  text: string;
  parameters: Array<{ value: unknown; type: number }>;
  prepare?: boolean;
  parsers?: unknown;
}
interface Pool {
  options: any;
  statements: Statement[];
  reserved: number;
  released: number;
  ended: boolean;
}
const recorded = () =>
  (globalThis as any).__moroFakeDatabaseDrivers as {
    pg: any[];
    pgClients: Array<{ statements: string[]; released: unknown[][]; emit: any }>;
    postgres: Pool[];
  };
const theirs = (): Pool => recorded().postgres[0] as Pool;
const texts = () => theirs().statements.map(({ text }) => text);

type Answer = (statement: { text: string; parameters?: any[] }) => unknown;
/** The rows the server gives, or it throws; the process id is the login's own. */
function server(answer: Answer, version = 4): void {
  (globalThis as any).__moroFakeDatabaseDrivers = {
    pg: [],
    pgClients: [],
    postgres: [],
    postgresVersion: version,
    answer: (statement: { text: string }) =>
      statement.text.includes('pg_backend_pid') ? pid() : answer(statement),
  };
}
let pid: () => unknown;
const failure = (code: string, more: object = {}) =>
  Object.assign(new Error(`server error ${code}`), { code, severity: 'ERROR', ...more });

describe('PostgreSQL adapter drivers', () => {
  let installed: Set<string>;

  beforeAll(() => globalLogger.setLevel('fatal'));
  afterAll(() => globalLogger.setLevel('error'));

  beforeEach(() => {
    installed = new Set(['pg', 'postgres']);
    pid = () => [{ pid: LOGIN_PID }];
    server(() => []);
    jest.spyOn(packageUtils, 'resolveUserPackage').mockImplementation((name: string) => {
      if (installed.has(name)) return path.join(FIXTURES, `${name}.cjs`);
      throw Object.assign(new Error(`Cannot find module '${name}'`), { code: 'MODULE_NOT_FOUND' });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const onPostgres = (options: object = {}) =>
    new PostgreSQLAdapter({ driver: 'postgres', ...options });

  describe('which one it takes', () => {
    it.each<[string, string[], 'pg' | 'postgres' | undefined, string | RegExp]>([
      ['pg when both are there', ['pg', 'postgres'], undefined, 'pg'],
      ['pg when it is the only one', ['pg'], undefined, 'pg'],
      ['postgres when it is the only one', ['postgres'], undefined, 'postgres'],
      ['postgres when that is asked for', ['pg', 'postgres'], 'postgres', 'postgres'],
      ['neither: names both', [], undefined, /npm install pg .*npm install postgres\)$/],
      ['no pg, though asked for', ['postgres'], 'pg', /^pg package is required.* npm install pg$/],
      [
        'no postgres, though asked for',
        ['pg'],
        'postgres',
        /^postgres package.* install postgres$/,
      ],
      ['one that does not exist', ['pg'], 'mysql' as 'pg', /Unknown PostgreSQL driver "mysql"/],
    ])('%s', async (_name, there, driver, expected) => {
      installed = new Set(there);
      const connecting = new PostgreSQLAdapter({ driver }).connect();
      if (expected instanceof RegExp) {
        await expect(connecting).rejects.toThrow(expected);
        return;
      }
      await connecting;
      expect([recorded().pg.length, recorded().postgres.length]).toEqual(
        expected === 'pg' ? [1, 0] : [0, 1]
      );
    });

    it('does not pass over a pg that is there and fails to load', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moro-broken-pg-'));
      const broken = path.join(dir, 'index.cjs');
      fs.writeFileSync(broken, "throw new Error('pg is broken');");
      jest
        .spyOn(packageUtils, 'resolveUserPackage')
        .mockImplementation(name => (name === 'pg' ? broken : path.join(FIXTURES, 'postgres.cjs')));
      try {
        await expect(new PostgreSQLAdapter({}).connect()).rejects.toThrow('pg is broken');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('refuses version 3 of postgres', async () => {
      server(() => [], 3);
      await expect(onPostgres().connect()).rejects.toThrow(
        /needs version 4 of the postgres package.* npm install postgres@4/
      );
    });
  });

  describe('the options of the postgres driver', () => {
    it('has the defaults of the adapter on pg', async () => {
      await onPostgres().connect();
      await new PostgreSQLAdapter({ driver: 'pg' }).connect();
      const { user, password, database, max, ssl } = theirs().options;
      const { host, port, ...pg } = recorded().pg[0];
      expect({ user, password, database, max, ssl }).toEqual(pg);
      expect(theirs().options.host).toEqual([host]);
      expect(theirs().options.port).toEqual([port]);
      expect(theirs().options).toMatchObject({
        prepare: true,
        idle_timeout: 10,
        fetch_types: false,
      });
      expect(theirs().options).toHaveProperty('max_pipeline', 1);
      expect(theirs().options).not.toHaveProperty('path');
    });

    it.each<[object, object]>([
      [
        { host: '::1', port: 6543, user: 'u', password: 'p', database: 'd', connectionLimit: 3 },
        { host: ['::1'], port: [6543], user: 'u', password: 'p', database: 'd', max: 3 },
      ],
      [{ host: '/var/run/postgresql', port: 5433 }, { path: '/var/run/postgresql/.s.PGSQL.5433' }],
      [{ ssl: true }, { ssl: true }],
      [{ ssl: { ca: 'PEM', checkServerIdentity: true } }, { ssl: { ca: 'PEM' } }],
      [
        { ssl: { checkServerIdentity: false } },
        { ssl: { checkServerIdentity: expect.any(Function) } },
      ],
      [{ prepare: false }, { prepare: false }],
      [{ pipeline: false }, { max_pipeline: 1 }],
    ])('%j', async (given, handed) => {
      await onPostgres(given).connect();
      expect(theirs().options).toMatchObject(handed);
    });

    it('tries a server that is gone again after a second at the most', async () => {
      await onPostgres().connect();
      const { backoff } = theirs().options;
      expect([1, 2, 5, 7, 50].map(backoff)).toEqual([0.02, 0.04, 0.32, 1, 1]);
    });
  });

  describe('statements on the postgres driver', () => {
    it('gives the rows and the counts the adapter knows from pg', async () => {
      const rows = [{ id: 1 }, { id: 2 }];
      server(({ text }) =>
        text.startsWith('DELETE')
          ? Object.assign([], { count: 3 })
          : text.includes('none')
            ? []
            : rows
      );
      const db = onPostgres();
      const result = await db.query('SELECT all');
      expect(result).toEqual(rows);
      // A plain array, not the driver's with its count, command and columns
      expect(Object.keys(result)).toEqual(['0', '1']);
      await expect(db.queryOne('SELECT all')).resolves.toEqual({ id: 1 });
      await expect(db.queryOne('SELECT none')).resolves.toBeNull();
      await expect(db.insert('t', { a: 1 })).resolves.toEqual({ id: 1 });
      await expect(db.update('t', { a: 1 }, { id: 1 })).resolves.toEqual({ id: 1 });
      await expect(db.delete('t', { id: 1 })).resolves.toBe(3);
    });

    it('sends the parameters as the types file writes them, and refuses a value alone', async () => {
      const db = onPostgres();
      await db.query('SELECT $1, $2', [undefined, { a: 1 }]);
      expect(theirs().statements[0]?.parameters).toEqual([
        { value: null, type: 705 },
        { value: '{"a":1}', type: 705 },
      ]);
      // Bytes for a JSON column go out as they are, not as what the driver makes of them
      const bytes = Buffer.from('{}');
      const { serializers } = (await db.getPool()).options;
      expect([serializers[114](bytes), serializers[114]('a')]).toEqual([bytes, 'a']);
      await expect(db.query('SELECT $1', 'a' as any)).rejects.toThrow('must be an array');
      // As on pg, statements without parameters may be several
      await db.query('SELECT 1; SELECT 2');
      expect(theirs().statements.at(-1)).toMatchObject({ parameters: [], prepare: undefined });
    });

    it('gives errors the names of the fields they have on pg', async () => {
      const error = failure('23505', {
        detail: 'Key (id)=(1) already exists.',
        schema_name: 'public',
        table_name: 't',
        column_name: 'id',
        constraint_name: 't_pkey',
        data_type_name: 'int4',
      });
      server(() => {
        throw error;
      });
      await expect(onPostgres().insert('t', { id: 1 })).rejects.toBe(error);
      expect(error).toMatchObject({
        code: '23505',
        schema: 'public',
        table: 't',
        column: 'id',
        constraint: 't_pkey',
        dataType: 'int4',
      });
    });

    it('reads the same values after the app has its sql', async () => {
      const db = onPostgres();
      await db.query('SELECT 1');
      const sql = await db.getPool();
      expect(typeof sql.unsafe).toBe('function');
      await db.query('SELECT 1');
      await db.query('SELECT $1', [1]);
      expect(theirs().statements.map(({ parsers }) => parsers)).toEqual([
        undefined,
        RESULT_PARSERS,
        RESULT_PARSERS,
      ]);
    });

    it('with pipeline: true, gives a transaction that uses the pool a second connection', async () => {
      // Sent down a busy connection it could end up behind a query that waits for a
      // lock of this transaction
      const db = onPostgres({ pipeline: true });
      const where = async () => {
        await db.query('SELECT on the pool');
        return theirs().statements.at(-1)?.connection;
      };
      expect(await where()).toBe('pool');
      expect(theirs().options).not.toHaveProperty('max_pipeline');
      const { inside, later } = await db.transaction(async tx => {
        await tx.query('SELECT 1');
        const nested = await where();
        // Released whether the query succeeds or not
        await expect(db.query('SELECT 1', 'x' as any)).rejects.toThrow('must be an array');
        return { inside: nested, later: () => where() };
      });
      expect(inside).toBe(2);
      expect(await later()).toBe('pool');
      expect([theirs().reserved, theirs().released]).toEqual([3, 3]);
    });

    it('without it, leaves such a query to the pool, which has a free connection for it', async () => {
      const db = onPostgres();
      await db.transaction(() => db.query('SELECT on the pool'));
      expect(theirs().statements.map(({ connection }) => connection)).toEqual([1, 'pool', 1]);
      expect(theirs().reserved).toBe(1);
    });

    it('closes the pool', async () => {
      const db = onPostgres();
      await db.disconnect();
      expect(theirs().ended).toBe(true);
    });
  });

  describe('prepared statements on the postgres driver', () => {
    /** Which of `times` runs of a statement were prepared. */
    async function prepared(db: PostgreSQLAdapter, times: number, sql = 'SELECT $1::int') {
      for (let i = 0; i < times; i++) await db.query(sql, [i]);
      return theirs()
        .statements.filter(({ text }) => text === sql)
        .map(({ prepare }) => prepare);
    }

    it('are prepared from the second time on, once it is known that the server is the server', async () => {
      const db = onPostgres();
      // The second run asks for the process id and does not wait for the answer
      expect(await prepared(db, 4)).toEqual([false, false, true, true]);
      expect(await prepared(db, 2, 'SELECT $1::text')).toEqual([false, true]);
      expect(texts().filter(text => text.includes('pg_backend_pid'))).toHaveLength(1);
    });

    it.each<[string, object, boolean[]]>([
      ['prepare: true', { prepare: true }, [false, true, true]],
      ['prepare: false', { prepare: false }, [false, false, false]],
    ])('%s does not ask', async (_name, options, expected) => {
      expect(await prepared(onPostgres(options), 3)).toEqual(expected);
      expect(texts().some(text => text.includes('pg_backend_pid'))).toBe(false);
    });

    it('are left out behind a pooler, which gives a process id of its own', async () => {
      pid = () => [{ pid: 12 }];
      const db = onPostgres();
      const info = jest.spyOn((db as any).logger, 'info').mockImplementation(() => {});
      expect(await prepared(db, 5)).toEqual([false, false, false, false, false]);
      expect(texts().filter(text => text.includes('pg_backend_pid'))).toHaveLength(1);
      expect(info).toHaveBeenCalledWith(expect.stringContaining('`prepare: true`'), 'PostgreSQL');
    });

    it.each<[string, () => never, boolean[], number]>([
      [
        'asks again after a connection was lost',
        () => {
          pid = () => [{ pid: LOGIN_PID }];
          throw failure('CONNECTION_CLOSED');
        },
        [false, false, false, true],
        2,
      ],
      [
        'does without where the server does not have the function',
        () => {
          throw failure('42883');
        },
        [false, false, false, false],
        1,
      ],
    ])('%s', async (_name, first, expected, asked) => {
      pid = first;
      expect(await prepared(onPostgres(), 4)).toEqual(expected);
      expect(texts().filter(text => text.includes('pg_backend_pid'))).toHaveLength(asked);
    });

    it.each(['26000', '42P05'])('go on without when the server answers %s', async code => {
      server(statement => {
        if ((statement as Statement).prepare) throw failure(code);
        return [{ a: 1 }];
      });
      const db = onPostgres({ prepare: true });
      await db.query('SELECT $1', [1]);
      // Refused before it ran: sent once more, and nothing is prepared after that
      await expect(db.query('SELECT $1', [2])).resolves.toEqual([{ a: 1 }]);
      await db.query('SELECT $1', [3]);
      expect(theirs().statements.map(({ prepare }) => prepare)).toEqual([
        false,
        true,
        false,
        false,
      ]);
    });

    it('do not repeat a statement of a transaction, which has failed as a whole', async () => {
      server(statement => {
        if ((statement as Statement).prepare) throw failure('26000');
        return [];
      });
      const db = onPostgres({ prepare: true });
      await db.query('SELECT $1', [1]);
      await expect(db.transaction(tx => tx.query('SELECT $1', [2]))).rejects.toThrow('26000');
      expect(texts()).toEqual(['SELECT $1', 'BEGIN', 'SELECT $1', 'ROLLBACK']);
    });

    it('in a transaction are not those with a *, whose columns may change', async () => {
      const db = onPostgres({ prepare: true });
      await db.transaction(async tx => {
        for (const text of ['SELECT * FROM t WHERE a = $1', 'SELECT a FROM t WHERE a = $1']) {
          await tx.query(text, [1]);
          await tx.query(text, [1]);
        }
      });
      const [, ...inside] = theirs().statements.map(({ prepare }) => prepare);
      expect(inside.slice(0, 4)).toEqual([false, false, false, true]);
    });

    it('are of a limited number, and none for a text that is seen once', () => {
      const statements = new PreparedTexts(2);
      expect(['a', 'a', 'a'].map(text => statements.isWorthIt(text))).toEqual([false, true, true]);
      for (let i = 0; i < 100; i++) expect(statements.isWorthIt(`once ${i}`)).toBe(false);
      expect(['b', 'b'].map(text => statements.isWorthIt(text))).toEqual([false, true]);
      expect(['c', 'c', 'a', 'b'].map(text => statements.isWorthIt(text))).toEqual([
        false,
        false,
        true,
        true,
      ]);
    });
  });

  describe('what the postgres driver reports', () => {
    it('writes notices and lost connections to the log of the app, not to the console', async () => {
      const db = onPostgres();
      await db.connect();
      const logger = (db as any).logger;
      const debug = jest.spyOn(logger, 'debug').mockImplementation(() => {});
      const error = jest.spyOn(logger, 'error').mockImplementation(() => {});
      const { onnotice, onclose } = theirs().options;

      onnotice({ severity: 'NOTICE', code: '42P07', message: 'relation exists, skipping' });
      expect(debug).toHaveBeenCalledWith('PostgreSQL notice: relation exists, skipping', 'Notice', {
        severity: 'NOTICE',
        code: '42P07',
      });
      onclose(1);
      onclose(1, new Error('closed'));
      expect(error).not.toHaveBeenCalled();
      onclose(1, Object.assign(new Error('closed'), { cause: new Error('read ECONNRESET') }));
      expect(error).toHaveBeenCalledWith('PostgreSQL pool error', 'Pool', {
        error: 'read ECONNRESET',
      });
    });
  });

  describe.each(['pg', 'postgres'] as const)('transactions on %s', driver => {
    /** The statements of the transaction, and what its connection was given back with. */
    const seen = () =>
      driver === 'pg'
        ? {
            texts: recorded().pgClients[0]?.statements,
            released: recorded().pgClients[0]?.released,
          }
        : {
            texts: theirs().statements.map(({ text }) => text),
            released: Array.from({ length: theirs().released }, () => []),
          };

    it('commits, on one connection', async () => {
      const db = new PostgreSQLAdapter({ driver });
      await expect(
        db.transaction(async tx => {
          await tx.query('SELECT 1');
          return 'done';
        })
      ).resolves.toBe('done');
      expect(seen()).toEqual({ texts: ['BEGIN', 'SELECT 1', 'COMMIT'], released: [[]] });
      if (driver === 'postgres') {
        expect(theirs().statements.every(({ connection }) => connection === 1)).toBe(true);
      }
    });

    it('rolls back when the callback throws, and gives its error', async () => {
      const db = new PostgreSQLAdapter({ driver });
      const mine = new Error('mine');
      await expect(
        db.transaction(async () => {
          throw mine;
        })
      ).rejects.toBe(mine);
      expect(seen()).toEqual({ texts: ['BEGIN', 'ROLLBACK'], released: [[]] });
    });

    it('gives the first error when the connection is gone and ROLLBACK fails too', async () => {
      const lost = new Error('terminating connection');
      const gone = new Error('not queryable');
      server(({ text }) => {
        if (text === 'SELECT 1') throw lost;
        if (text === 'ROLLBACK') throw gone;
        return [];
      });
      const db = new PostgreSQLAdapter({ driver });
      await expect(db.transaction(tx => tx.query('SELECT 1'))).rejects.toBe(lost);
      // `pg` is told not to use the client again; `postgres` knows
      expect(seen().released).toEqual(driver === 'pg' ? [[gone]] : [[]]);
    });
  });

  it('survives a pg connection that is lost between two statements of a transaction', async () => {
    const db = new PostgreSQLAdapter({ driver: 'pg' });
    await db.transaction(async () => {
      // An 'error' that nobody listens to is thrown, and would end the process
      expect(() =>
        recorded().pgClients[0]?.emit('error', new Error('Connection terminated unexpectedly'))
      ).not.toThrow();
    });
  });
});
