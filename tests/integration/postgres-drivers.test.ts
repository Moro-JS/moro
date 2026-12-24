/**
 * @jest-environment ./tests/fixtures/node-require-environment.cjs
 */
// The PostgreSQL adapter on its two real drivers, `pg` and `postgres`, against a
// real server. `pg` is the reference: the same calls have to give the same values,
// row counts and errors on `postgres`.
//
// Skipped unless a server is named, as neither driver is installed here:
//
//   scripts/test-postgres.sh        starts one in Docker, with the drivers beside it
//
//   MORO_TEST_POSTGRES=postgres://user:password@localhost:5432/database \
//   MORO_TEST_POSTGRES_DRIVERS=/a/folder/with/both/in/its/node_modules \
//     npx jest tests/integration/postgres-drivers.test.ts
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import path from 'path';
import { DrizzleAdapter } from '../../src/core/database/adapters/drizzle.js';
import * as driverSupport from '../../src/core/database/adapters/driver-support.js';
import { PostgreSQLAdapter } from '../../src/core/database/adapters/postgresql.js';
import { logger as globalLogger } from '../../src/core/logger/index.js';

const SERVER = process.env.MORO_TEST_POSTGRES;
const DRIVERS = process.env.MORO_TEST_POSTGRES_DRIVERS ?? path.resolve(__dirname, '../..');
const SCHEMA = `moro_test_${process.pid}`;

type Driver = 'pg' | 'postgres';
type Options = ConstructorParameters<typeof PostgreSQLAdapter>[0];

/** A package of the drivers' folder. `postgres` is an ES module: Node 22.12 or later. */
function installed(name: string): any {
  const loaded = (globalThis as any).nodeCreateRequire(path.join(DRIVERS, 'index.js'))(name);
  return loaded.default ?? loaded;
}

function connectTo(driver: Driver, options: Options = {}): PostgreSQLAdapter {
  const url = new URL(SERVER as string);
  return new PostgreSQLAdapter({
    driver,
    host: url.hostname,
    port: Number(url.port || 5432),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ...options,
  });
}

const ERROR_FIELDS = [
  'code',
  'message',
  'severity',
  'detail',
  'hint',
  'position',
  'where',
  'schema',
  'table',
  'column',
  'constraint',
  'dataType',
];

/** What a call came to: its value, or what an application reads of its error. */
async function outcome(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return { value: await run() };
  } catch (error: any) {
    return { error: Object.fromEntries(ERROR_FIELDS.map(field => [field, error[field]])) };
  }
}

/** The kind of a value, which toEqual() does not look at. */
function kind(value: any): unknown {
  if (Array.isArray(value)) return value.map(kind);
  if (Buffer.isBuffer(value)) return 'Buffer';
  if (value === null || typeof value !== 'object') return typeof value;
  const name = Object.prototype.toString.call(value).slice(8, -1);
  return name === 'Object' ? Object.entries(value).map(([key, item]) => [key, kind(item)]) : name;
}

(SERVER ? describe : describe.skip)('PostgreSQL adapter on real drivers', () => {
  let onPg: PostgreSQLAdapter;
  let onPostgres: PostgreSQLAdapter;
  const opened: PostgreSQLAdapter[] = [];
  const open = (driver: Driver, options?: Options) => {
    const db = connectTo(driver, options);
    opened.push(db);
    return db;
  };

  /** Runs the same on both drivers, and expects the same to come of it. */
  async function same(run: (db: PostgreSQLAdapter) => Promise<unknown>): Promise<any> {
    const expected = await outcome(() => run(onPg));
    const actual = await outcome(() => run(onPostgres));
    expect(actual).toEqual(expected);
    expect(kind(actual)).toEqual(kind(expected));
    return expected;
  }

  /** Both tables of the CRUD tests, as they are at the start of a test. */
  async function tables(): Promise<void> {
    await onPg.query(`
      DROP TABLE IF EXISTS ${SCHEMA}_child, ${SCHEMA}_parent;
      CREATE TABLE ${SCHEMA}_parent (
        id int PRIMARY KEY, name text NOT NULL, score numeric CHECK (score > 0),
        at timestamptz, tags text[], data jsonb, raw bytea
      );
      CREATE TABLE ${SCHEMA}_child (
        id serial PRIMARY KEY, parent int REFERENCES ${SCHEMA}_parent (id)
      );
    `);
  }
  const PARENT = `${SCHEMA}_parent`;

  beforeAll(async () => {
    globalLogger.setLevel('fatal');
    jest
      .spyOn(driverSupport, 'importDriver')
      .mockImplementation(async name => ({ default: installed(name) }));
    onPg = open('pg');
    onPostgres = open('postgres');
    await onPg.query(`
      CREATE SCHEMA ${SCHEMA};
      CREATE TYPE ${SCHEMA}.mood AS ENUM ('good', 'bad');
      CREATE TYPE ${SCHEMA}.pair AS (a int, b text);
      CREATE DOMAIN ${SCHEMA}.word AS text;
    `);
    await tables();
  });

  afterAll(async () => {
    await onPg.query(
      `DROP TABLE IF EXISTS ${SCHEMA}_child, ${SCHEMA}_parent; DROP SCHEMA ${SCHEMA} CASCADE`
    );
    await Promise.all(opened.map(db => db.disconnect().catch(() => {})));
    jest.restoreAllMocks();
    globalLogger.setLevel('error');
  });

  describe('values in results', () => {
    const mood = `${SCHEMA}.mood`;
    const values: string[] = [
      `NULL`, `1::int2`, `2147483647::int4`, `9007199254740993::int8`, `1::oid`, `1.50::numeric`,
      `'NaN'::numeric`, `0.1::float4`, `1e300::float8`, `'Infinity'::float8`, `true`, `false`,
      `'a'::text`, `'a'::varchar(3)`, `'a'::char(3)`, `'a'::"char"`, `'a'::name`, `''::text`,
      `'{"a": [1, null, "ü"]}'::json`, `'{"a": [1, null, "ü"]}'::jsonb`, `'null'::jsonb`, `'"a"'::json`,
      `'\\x00ff'::bytea`, `''::bytea`, `'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid`,
      `'2026-07-04'::date`, `'0044-03-15 BC'::date`, `'infinity'::date`, `'2026-07-04 05:06:07.89'::timestamp`,
      `'0099-01-02 03:04:05'::timestamp`, `'-infinity'::timestamp`, `'2026-07-04 05:06:07.891234+02'::timestamptz`,
      `'1890-01-02 03:04:05+00'::timestamptz`, `'infinity'::timestamptz`, `'05:06:07.8'::time`, `'05:06:07+02'::timetz`,
      `'1 year 2 mons -3 days 04:05:06.789'::interval`, `'0'::interval`, `'-04:05'::interval`,
      `'(1.5,-2)'::point`, `'<(1,2),3>'::circle`, `'((0,0),(1,1))'::box`, `'{1,2,3}'::line`, `'((0,0),(1,1))'::path`,
      `'10.1.2.3/8'::inet`, `'10.0.0.0/8'::cidr`, `'08:00:2b:01:02:03'::macaddr`, `12.34::money`,
      `B'101'::bit(3)`, `B'101'::varbit`, `'<a>b</a>'::xml`, `'a b'::tsvector`, `'a & b'::tsquery`,
      `'[1,5)'::int4range`, `'{[1,2),[5,6)}'::int4multirange`, `'good'::${mood}`, `(1, 'b')::${SCHEMA}.pair`,
      `'a'::${SCHEMA}.word`, `'pg_class'::regclass`, `'0/16B3748'::pg_lsn`, `ROW(1, 'a')`,
      `'{1,NULL,3}'::int2[]`, `'{1,-2}'::int4[]`, `'{9007199254740993}'::int8[]`, `'{1}'::oid[]`,
      `'{1.50,NaN}'::numeric[]`, `'{0.1}'::float4[]`, `'{1e300}'::float8[]`, `'{t,f,NULL}'::bool[]`,
      `'{a,"b,c","d\\"e",NULL,"NULL",""}'::text[]`, `'{a}'::varchar[]`, `'{a}'::char(2)[]`, `'{a}'::name[]`, `'{a}'::"char"[]`,
      `'{{1,2},{3,4}}'::int4[]`, `'[0:1]={7,8}'::int4[]`, `'{}'::text[]`,
      `ARRAY['{"a": 1}'::json]`, `ARRAY['{"a": 1}'::jsonb, NULL]`, `ARRAY['\\x00ff'::bytea]`,
      `ARRAY['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid]`, `ARRAY['2026-07-04'::date, NULL]`,
      `ARRAY['2026-07-04 05:06:07'::timestamp]`, `ARRAY['2026-07-04 05:06:07+00'::timestamptz]`, `ARRAY['05:06:07'::time]`,
      `ARRAY['1 day'::interval]`, `ARRAY['(1,2)'::point]`, `ARRAY['<(1,2),3>'::circle]`, `ARRAY['((0,0),(1,1))'::box]`,
      `ARRAY['10.1.2.3'::inet]`, `ARRAY['10.0.0.0/8'::cidr]`, `ARRAY['08:00:2b:01:02:03'::macaddr]`, `ARRAY[12.34::money]`,
      `ARRAY['[1,5)'::int4range]`, `ARRAY['[1,5)'::numrange]`, `ARRAY['good'::${mood}]`, `ARRAY[(1, 'b')::${SCHEMA}.pair]`,
      `ARRAY[B'101'::bit(3)]`, `ARRAY['a'::${SCHEMA}.word]`, `ARRAY['<a/>'::xml]`,
    ]; // prettier-ignore

    it.each(values)('%s', async value => {
      await same(db => db.query(`SELECT ${value} AS v`));
      // With a parameter a statement goes another way, and prepared a third one
      for (let run = 0; run < 3; run++) {
        await same(db => db.query(`SELECT ${value} AS v WHERE $1::int = 1`, [1]));
      }
    });

    it('have intervals with the methods they have on pg', async () => {
      const sql = `SELECT '1 year 2 mons -3 days 04:05:06.789'::interval AS v`;
      const [expected, actual] = [await onPg.queryOne(sql), await onPostgres.queryOne(sql)];
      for (const method of ['toPostgres', 'toISOString', 'toISO']) {
        expect(actual.v[method]()).toBe(expected.v[method]());
      }
    });

    it('have the last of two columns with the same name, and names as they are', async () => {
      await same(db => db.query(`SELECT 1 AS a, 2 AS a, 3 AS "A b", 4 AS "__proto_", 5`));
    });
  });

  describe('values in parameters', () => {
    const date = new Date(2026, 6, 4, 5, 6, 7, 89);
    const values: Array<[string, unknown]> = [
      ['text', undefined], ['text', null], ['text', ''], ['text', "it's"], ['text', 12], ['text', true],
      ['int4', 5], ['int4', '5'], ['int4', 'five'], ['int4', 1.5], ['int8', 9007199254740993n], ['int8', '7'],
      ['numeric', 1.5], ['numeric', '1.50'], ['numeric', NaN], ['float8', 1e300], ['float8', Infinity],
      ['bool', true], ['bool', 'f'], ['date', date], ['date', '2026-07-04'], ['timestamp', date], ['timestamptz', date],
      ['timestamptz', new Date(NaN)], ['timestamptz', '2026-07-04T05:06:07Z'], ['interval', '1 day'],
      ['json', { a: [1, null], b: 'ü' }], ['jsonb', { a: "it's" }], ['jsonb', '[1]'], ['jsonb', [1, 2]], ['jsonb', '"a"'],
      ['int4[]', [1, null, 3]], ['int4[]', [[1, 2], [3, 4]]], ['int4[]', []], ['int4[]', '{1,2}'],
      ['text[]', ['a,b', 'c"d', 'e\\f', null, undefined, '', 'NULL', '{}']], ['bool[]', [true, false]],
      ['timestamptz[]', [date, null]], ['jsonb[]', [{ a: 1 }, null]], ['uuid[]', ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11']],
      ['bytea', Buffer.from([0, 255, 92, 39])], ['bytea', new Uint8Array([1, 2])], ['bytea', Buffer.alloc(0)],
      ['bytea', Buffer.alloc(70000, 7)], ['bytea[]', [Buffer.from('a'), new Uint8Array([0])]],
      ['text', Buffer.from('ü\\x41')], ['varchar', Buffer.from('a')], ['json', Buffer.from('{"a":"\\n"}')],
      ['text', Buffer.from([104, 255])], ['uuid', Buffer.alloc(16, 7)], ['bool', Buffer.from([1])], ['bool', Buffer.from([0])],
      [`${SCHEMA}.mood`, 'good'], [`${SCHEMA}.mood`, 'none'], [`${SCHEMA}.mood[]`, ['good', 'bad']], [`${SCHEMA}.word`, 'a'],
      [`${SCHEMA}.pair`, '(1,b)'], ['int4range', '[1,5)'], ['inet', '10.1.2.3'], ['point', '(1,2)'],
      ['text', { toPostgres: () => 'mine' }], ['text', { toPostgres: (prepare: any) => prepare(['x', 1]) }],
    ]; // prettier-ignore

    it.each(values)('%s: %j', async (type, value) => {
      for (let run = 0; run < 3; run++) {
        await same(db => db.query(`SELECT $1::${type} AS v`, [value]));
      }
    });

    it('come back out of a table, and are refused where they do not fit', async () => {
      const bytes = Buffer.from('{"a": "\\n"}');
      for (const [column, value] of [
        ['name', 'a'],
        ['name', bytes],
        ['name', null],
        ['score', '1.50'],
        ['score', -1],
        ['at', date],
        ['tags', ['a', 'b']],
        ['data', { a: 1 }],
        ['raw', bytes],
        ['nothing', 1],
      ] as Array<[string, unknown]>) {
        await tables();
        const insert = async (db: PostgreSQLAdapter, id: number) =>
          ({ ...(await db.insert<any>(PARENT, { name: 'x', [column]: value, id })), id: 0 }); // prettier-ignore
        const expected = await outcome(() => insert(onPg, 1));
        const actual: any = await outcome(() => insert(onPostgres, 2));
        // The failing row names its id
        const forId = (text: string) => JSON.stringify(text ?? null).replace(/\((1|2),/g, '(n,');
        if (actual.error) expect(forId(actual.error.detail)).toBe(forId((expected as any).error.detail)); // prettier-ignore
        const { detail: _a, ...left } = (actual.error ?? {}) as any;
        const { detail: _b, ...right } = ((expected as any).error ?? {}) as any;
        expect(left).toEqual(right);
        expect(actual.value).toEqual((expected as any).value);
      }
    });

    it('that are bytes for a type of the app itself are refused, not guessed', async () => {
      const bytes = Buffer.from('good');
      await expect(onPostgres.query(`SELECT $1::${SCHEMA}.mood`, [bytes])).rejects.toThrow(
        /A Buffer was given .* \$1::bytea or \$1::text/
      );
      await same(db => db.query(`SELECT $1::text::${SCHEMA}.mood AS v`, [bytes]));
    });
  });

  describe('the methods of the adapter', () => {
    it('insert, read, change, count and delete rows', async () => {
      await same(async db => {
        await tables();
        const row = {
          name: 'a',
          at: new Date(0),
          tags: ['x'],
          data: { n: [1] },
          raw: Buffer.from('r'),
        };
        return [
          await db.insert(PARENT, { id: 1, ...row }),
          await db.insert(PARENT, { id: 2, name: 'b', score: 2.5 }),
          await db.insert(PARENT, { id: 3, name: 'b' }),
          await db.query(`SELECT id, name FROM ${PARENT} WHERE id > $1 ORDER BY id`, [1]),
          await db.queryOne(`SELECT count(*) FROM ${PARENT}`),
          await db.queryOne(`SELECT 1 FROM ${PARENT} WHERE id = $1`, [9]),
          await db.update(PARENT, { name: 'c', tags: null }, { id: 1, name: 'a' }),
          await db.update(PARENT, { name: 'c' }, { id: 9 }),
          await db.delete(PARENT, { name: 'b' }),
          await db.delete(PARENT, { name: 'b' }),
          await db.query(`SELECT * FROM ${PARENT}`),
        ];
      });
    });

    it.each<[string, string, unknown[] | undefined]>([
      ['a duplicate key', `INSERT INTO ${PARENT} (id, name) VALUES ($1, 'x'), ($1, 'x')`, [1]],
      ['NULL where there must be a value', `INSERT INTO ${PARENT} (id) VALUES (1)`, undefined],
      ['a value a CHECK refuses', `INSERT INTO ${PARENT} VALUES ($1, 'a', $2)`, [1, -1]],
      ['a row that is not there', `INSERT INTO ${SCHEMA}_child (id, parent) VALUES (1, $1)`, [99]],
      ['a syntax error', 'SELEC 1', undefined],
      ['a syntax error with parameters', 'SELECT $1 FROM', [1]],
      ['a table that is not there', 'SELECT * FROM moro_nothing WHERE a = $1', [1]],
      ['too few parameters', 'SELECT $1::int, $2::int', [1]],
      ['division by zero', 'SELECT 1 / $1::int', [0]],
      ['an error raised in a function', `DO $$ BEGIN RAISE EXCEPTION 'no' USING HINT = 'h', DETAIL = 'd', ERRCODE = 'P0099'; END $$`, undefined], // prettier-ignore
    ])('give the error of the server: %s', async (_name, sql, parameters) => {
      await tables();
      const { error } = await same(db => db.query(sql, parameters));
      expect(error.code).toMatch(/^[0-9A-Z]{5}$/);
      // The connection is as good as before
      await same(db => db.query('SELECT 1 AS a'));
    });

    it('run several statements at once', async () => {
      await same(db => db.query('SELECT 1 AS a; SELECT 2 AS b'));
    });
  });

  describe('transactions', () => {
    const names = (db: PostgreSQLAdapter) => db.query(`SELECT id, name FROM ${PARENT} ORDER BY id`);

    it('commit, and are seen by nobody else before that', async () => {
      await same(async db => {
        await tables();
        const inside = await db.transaction(async tx => {
          await tx.insert(PARENT, { id: 1, name: 'a' });
          await tx.update(PARENT, { name: 'b' }, { id: 1 });
          return [await tx.queryOne(`SELECT name FROM ${PARENT}`), await names(db)];
        });
        return [inside, await names(db)];
      });
    });

    it('roll back, whether the callback or the server objects', async () => {
      await same(async db => {
        await tables();
        const mine = await outcome(() =>
          db.transaction(async tx => {
            await tx.insert(PARENT, { id: 1, name: 'a' });
            throw new Error('mine');
          })
        );
        const theirs = await outcome(() =>
          db.transaction(async tx => {
            await tx.insert(PARENT, { id: 1, name: 'a' });
            await tx.insert(PARENT, { id: 1, name: 'a' });
          })
        );
        // Caught, but the transaction has failed: COMMIT rolls back
        const caught = await outcome(() =>
          db.transaction(async tx => {
            await tx.insert(PARENT, { id: 1, name: 'a' });
            await tx.query('SELECT 1 / 0').catch(() => {});
            return outcome(() => tx.query('SELECT 1'));
          })
        );
        return [mine, theirs, caught, await names(db)];
      });
    });

    it('can be rolled back in part, with savepoints', async () => {
      await same(async db => {
        await tables();
        await db.transaction(async tx => {
          await tx.insert(PARENT, { id: 1, name: 'a' });
          await tx.query('SAVEPOINT s');
          await tx.insert(PARENT, { id: 1, name: 'again' }).catch(() => {});
          await tx.query('ROLLBACK TO SAVEPOINT s');
          await tx.insert(PARENT, { id: 2, name: 'b' });
        });
        return names(db);
      });
    });

    it('keep the order of statements that nobody waited for', async () => {
      await same(async db => {
        await tables();
        await db.transaction(tx =>
          Promise.all([
            tx.insert(PARENT, { id: 1, name: 'a', raw: Buffer.from('bytes') }),
            tx.insert(`${SCHEMA}_child`, { id: 1, parent: 1 }),
            tx.update(PARENT, { name: 'last' }, { id: 1 }),
          ])
        );
        return names(db);
      });
    });

    it.each<Driver>(['pg', 'postgres'])('wait for a connection of the pool on %s', async driver => {
      const db = open(driver, { connectionLimit: 2 });
      let now = 0;
      let most = 0;
      const all = Array.from({ length: 8 }, (_, n) =>
        db.transaction(async tx => {
          most = Math.max(most, ++now);
          const row = await tx.queryOne<{ n: number }>('SELECT $1::int AS n, pg_sleep(0.02)', [n]);
          now--;
          return row?.n;
        })
      );
      await expect(Promise.all(all)).resolves.toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(most).toBe(2);
    });
  });

  it.each<[string, Driver, Options]>([
    ['pg', 'pg', {}],
    ['postgres', 'postgres', {}],
    ['postgres with pipeline: true', 'postgres', { pipeline: true }],
  ])('a transaction can wait for a query on the busy pool: %s', async (_name, driver, options) => {
    const db = open(driver, { connectionLimit: 5, ...options });
    await tables();
    await db.insert(PARENT, { id: 1, name: 'a' });
    const rename = `UPDATE ${PARENT} SET name = $1 WHERE id = 1`;
    let done = false;
    const others = [
      ...Array.from({ length: 2 }, () => () => db.query(rename, ['b'])),
      ...Array.from({ length: 12 }, () => () => db.query('SELECT $1::int AS a', [1])),
    ].map(async run => {
      while (!done) await run();
    });
    // A transaction that is stuck fails when its connection is ended from outside
    const stuck = setTimeout(() => {
      const idle = `state = 'idle in transaction' AND query LIKE $1`;
      void onPg.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE ${idle}`, [
        `%${PARENT}%`,
      ]);
    }, 5000);
    // The transaction has the row that the others wait for. Its query on the pool
    // must not be put behind theirs.
    try {
      for (let i = 0; i < 100; i++) {
        await db.transaction(async tx => {
          await tx.query(rename, ['c']);
          await new Promise(resolve => setTimeout(resolve, 1));
          await db.query('SELECT $1::text AS a', ['b']);
        });
      }
    } finally {
      clearTimeout(stuck);
      done = true;
      await Promise.all(others);
    }
  });

  describe('prepared statements on postgres', () => {
    const count = (db: PostgreSQLAdapter) =>
      db.queryOne(`SELECT count(*)::int AS n FROM pg_prepared_statements`);
    const run = async (db: PostgreSQLAdapter) => {
      for (let i = 0; i < 5; i++) await db.query('SELECT $1::int AS a', [i]);
    };

    it.each<[string, Options, number]>([
      ['are used without being asked for', {}, 1],
      ['are not with prepare: false', { prepare: false }, 0],
    ])('%s', async (_name, options, expected) => {
      const db = open('postgres', { connectionLimit: 1, ...options });
      await run(db);
      await expect(count(db)).resolves.toEqual({ n: expected });
    });

    it('follow a table that is changed under them', async () => {
      const db = open('postgres', { connectionLimit: 1, prepare: true });
      const all = `SELECT * FROM ${PARENT} WHERE id = $1`;
      const columns = async () => Object.keys((await db.queryOne(all, [1])) ?? {}).length;
      await tables();
      await db.insert(PARENT, { id: 1, name: 'a' });
      const before = [await columns(), await columns(), await columns()];
      await onPg.query(`ALTER TABLE ${PARENT} ADD COLUMN more int`);
      const after = [await columns(), await columns()];
      await onPg.query(`ALTER TABLE ${PARENT} ADD COLUMN evenmore int`);
      const inside = await db.transaction(async tx =>
        Object.keys((await tx.queryOne(all, [1])) ?? {}).length); // prettier-ignore
      expect([before, after, inside]).toEqual([[7, 7, 7], [8, 8], 9]); // prettier-ignore
    });
  });

  describe.each<Driver>(['pg', 'postgres'])('the connection on %s', driver => {
    /** Ends every other session of `db`, as a server that is restarted does. */
    const cut = async (db: PostgreSQLAdapter) => {
      const { pid } = (await db.queryOne<any>('SELECT pg_backend_pid() AS pid')) ?? {};
      return () => onPg.query('SELECT pg_terminate_backend($1)', [pid]);
    };
    const again = async (db: PostgreSQLAdapter) => {
      for (let tries = 0; ; tries++) {
        const result: any = await outcome(() => db.queryOne('SELECT 1 AS a'));
        if (result.value || tries === 50) return result;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };

    it('is made again after it was lost while nobody used it', async () => {
      const db = open(driver, { connectionLimit: 1 });
      await (
        await cut(db)
      )();
      await new Promise(resolve => setTimeout(resolve, 50));
      await expect(again(db)).resolves.toEqual({ value: { a: 1 } });
    });

    it('fails the transaction it is lost in, and nothing after it', async () => {
      const db = open(driver, { connectionLimit: 1 });
      const end = await cut(db);
      await tables();
      await expect(
        db.transaction(async tx => {
          await tx.insert(PARENT, { id: 1, name: 'a' });
          await end();
          await new Promise(resolve => setTimeout(resolve, 50));
          await tx.insert(PARENT, { id: 2, name: 'b' });
        })
      ).rejects.toThrow();
      await expect(again(db)).resolves.toEqual({ value: { a: 1 } });
      await expect(db.query(`SELECT id FROM ${PARENT}`)).resolves.toEqual([]);
    });

    it('closes when the queries that run are done, and takes no more', async () => {
      const db = open(driver, { connectionLimit: 2 });
      await db.connect();
      const running = [1, 2].map(n => db.queryOne('SELECT $1::int AS n, pg_sleep(0.1)', [n]));
      // On `pg` a query has its connection a moment later
      await new Promise(resolve => setTimeout(resolve, 50));
      await db.disconnect();
      const rows = (await Promise.all(running)) as Array<{ n: number }>;
      expect(rows.map(({ n }) => n)).toEqual([1, 2]);
      await expect(db.query('SELECT 1')).rejects.toThrow();
    });

    it('that cannot be made is an error that says why', async () => {
      const refused = open(driver, { host: '127.0.0.1', port: 1 });
      await expect(refused.connect()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
      const unknown = open(driver, { database: 'moro_nothing' });
      await expect(unknown.query('SELECT 1')).rejects.toMatchObject({ code: '3D000' });
    });

    it('says nothing on the console about notices', async () => {
      const written: unknown[] = [];
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(method =>
        jest.spyOn(console, method).mockImplementation((...line) => void written.push(line))
      );
      await open(driver).query('DROP TABLE IF EXISTS moro_nothing');
      spies.forEach(spy => spy.mockRestore());
      expect(written).toEqual([]);
    });
  });

  it('shares its pool with Drizzle, which counts the rows it deletes', async () => {
    const { pgTable, integer, text, timestamp } = installed('drizzle-orm/pg-core');
    const parent = pgTable(PARENT, { id: integer().primaryKey(), name: text(), at: timestamp({ withTimezone: true }) }); // prettier-ignore
    const now = `SELECT '2026-07-04 05:06:07'::timestamp AS v`;
    await same(async db => {
      await tables();
      const { drizzle } = installed(`drizzle-orm/${db === onPg ? 'node-postgres' : 'postgres-js'}`);
      const before = await db.query(now);
      const orm = new DrizzleAdapter({ database: drizzle(await db.getPool()), schema: { parent } });
      for (const id of [1, 2, 3]) await orm.insert('parent', { id, name: 'a', at: new Date(0) });
      const deleted = [
        await orm.delete('parent', { id: 1 }),
        await orm.transaction(tx => tx.delete('parent', { name: 'a' })),
        await orm.delete('parent', { name: 'a' }),
      ];
      expect(deleted).toEqual([1, 2, 0]);
      // Drizzle has its own way with dates on `postgres`; the adapter keeps to its own
      expect(await db.query(now)).toEqual(before);
      return deleted;
    });
  });
});
