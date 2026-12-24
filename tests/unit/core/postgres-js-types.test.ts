// What the PostgreSQL adapter sends and reads on the `postgres` driver. The
// expected values are what `pg` 8 does with the same input; the two are compared
// on a real server in tests/integration/postgres-drivers.test.ts.
import { describe, it, expect } from '@jest/globals';
import {
  PostgresInterval,
  RESULT_PARSERS,
  RESULT_TYPES,
  toParameter,
  writeBytes,
} from '../../../src/core/database/adapters/postgres-js-types.js';

const UNKNOWN = 705;
const sent = (value: unknown) => toParameter(value).value;
const read = (type: number, text: string) => {
  const parse = RESULT_PARSERS[type];
  if (parse === undefined) throw new Error(`no reader for type ${type}`);
  return parse(text);
};

describe('values sent through the postgres driver', () => {
  const custom = { toPostgres: (prepare: (value: unknown) => unknown) => [prepare(1), 'b"c'] };
  const cases: Array<[string, unknown, string | null]> = [
    ['null', null, null],
    ['undefined', undefined, null],
    ['a string', "it's", "it's"],
    ['an empty string', '', ''],
    ['a number', 1.5, '1.5'],
    ['NaN', NaN, 'NaN'],
    ['a bigint', 9007199254740993n, '9007199254740993'],
    ['a boolean', false, 'false'],
    ['an object, as JSON', { a: [1, null], b: 'ü' }, '{"a":[1,null],"b":"ü"}'],
    ['an object whose toJSON() is undefined', { toJSON: () => undefined }, null],
    ['an object with toPostgres()', custom, '{"1","b\\"c"}'],
    ['an empty array', [], '{}'],
    ['an array', [1, 'a,b', null, undefined, true], '{"1","a,b",NULL,NULL,"true"}'],
    ['an array to be escaped', ['"', '\\', '{}', 'NULL', ''], '{"\\"","\\\\","{}","NULL",""}'],
    ['a nested array', [[1, 2], [], [[3]]], '{{"1","2"},{},{{"3"}}}'],
    ['an array of objects', [{ a: 'x' }], '{"{\\"a\\":\\"x\\"}"}'],
    ['an array of bytes', [Buffer.from('hi'), new Uint8Array([0, 255])], '{\\\\x6869,\\\\x00ff}'],
  ];

  it.each(cases)('%s', (_name, value, text) => {
    // "unknown": the server takes the type from the place in the statement
    expect(toParameter(value)).toEqual({ value: text, type: UNKNOWN });
  });

  it('sends a Date as local time with its offset', () => {
    const date = new Date(2026, 6, 4, 5, 6, 7, 8);
    const text = String(sent(date));
    expect(text).toMatch(/^2026-07-04T05:06:07\.008[+-]\d\d:\d\d$/);
    expect(new Date(text).getTime()).toBe(date.getTime());

    const early = new Date(2026, 0, 1);
    early.setFullYear(44);
    expect(sent(early)).toMatch(/^0044-01-01T00:00:00\.000/);
    early.setFullYear(-43);
    expect(sent(early)).toMatch(/^0044-01-01T00:00:00\.000.* BC$/);
    expect(sent([date])).toBe(`{"${text}"}`);
  });

  it('refuses an object that is given back by its own toPostgres()', () => {
    const loop = { toPostgres: (): unknown => loop };
    expect(() => toParameter(loop)).toThrow(/circular reference/);
  });

  describe('bytes', () => {
    const bytes = Buffer.from('xx{"a":"\\n"}').subarray(2);

    it('leaves their type to the server', () => {
      expect(toParameter(bytes).type).toBe(0);
      expect(toParameter(new Uint8Array(bytes)).type).toBe(0);
      expect(Buffer.compare(toParameter(bytes).value as Buffer, bytes)).toBe(0);
      expect(Buffer.compare(toParameter(new Uint16Array([1])).value as Buffer, Buffer.from([1, 0]))) //
        .toBe(0);
    });

    it('cannot be made a string by accident, and leaves the Buffer of the app alone', () => {
      expect(() => String(toParameter(bytes).value)).toThrow(/\$1::bytea or \$1::text/);
      expect(String(bytes)).toBe('{"a":"\\n"}');
    });

    it('are written as what the type they meet is made of', () => {
      const text = (value: unknown) => `text ${String(value)}`;
      const writers: Record<number, (value: unknown) => unknown> = {};
      for (const type of [16, 17, 19, 23, 25, 114, 142, 1042, 1043, 2950, 3802]) {
        writers[type] = text;
      }
      writeBytes(writers);
      const written = (type: number, value: unknown) => writers[type]?.(value);
      const parameter = (value: Uint8Array) => toParameter(value).value;

      for (const type of [19, 25, 114, 142, 1042, 1043, 3802]) {
        expect(Buffer.compare(written(type, parameter(bytes)) as Buffer, bytes)).toBe(0);
        expect(written(type, 'a')).toBe('text a');
      }
      expect(written(16, parameter(Buffer.from([1])))).toBe('t');
      expect(written(16, parameter(Buffer.from([0])))).toBe('f');
      expect(written(2950, parameter(Buffer.alloc(16, 0xab)))).toBe('ab'.repeat(16));
      // Neither is a boolean, and nobody knows how an integer is written
      expect(() => written(16, parameter(Buffer.from('no')))).toThrow(/A Buffer was given/);
      expect(() => written(23, parameter(Buffer.from([0, 0, 0, 1])))).toThrow(/A Buffer was given/);
    });
  });
});

describe('results read through the postgres driver', () => {
  const [DATE, TIMESTAMP, TIMESTAMPTZ] = [1082, 1114, 1184] as const;
  const early = new Date(2026, 0, 2, 3, 4, 5);
  early.setFullYear(99);
  const caesar = new Date(2026, 2, 15);
  caesar.setFullYear(-43);

  const cases: Array<[string, number, string, unknown]> = [
    ['date, as local midnight', DATE, '2026-01-02', new Date(2026, 0, 2)],
    ['date BC', DATE, '0044-03-15 BC', caesar],
    ['timestamp', TIMESTAMP, '2026-01-02 03:04:05', new Date(2026, 0, 2, 3, 4, 5)],
    ['timestamp .5', TIMESTAMP, '2026-01-02 03:04:05.5', new Date(2026, 0, 2, 3, 4, 5, 500)],
    ['timestamp in the year 99', TIMESTAMP, '0099-01-02 03:04:05', early],
    [
      'timestamptz, cut to milliseconds',
      TIMESTAMPTZ,
      '2026-01-02 03:04:05.678999+00',
      new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678)),
    ],
    [
      'timestamptz +05:30',
      TIMESTAMPTZ,
      '2026-01-02 03:04:05+05:30',
      new Date(Date.UTC(2026, 0, 1, 21, 34, 5)),
    ],
    [
      'timestamptz with seconds in its offset',
      TIMESTAMPTZ,
      '1890-01-02 03:04:05-00:25:21',
      new Date(Date.UTC(1890, 0, 2, 3, 29, 26)),
    ],
    ['infinity', TIMESTAMPTZ, 'infinity', Infinity],
    ['-infinity', DATE, '-infinity', -Infinity],
    ['a DateStyle other than ISO', DATE, '02/01/2026', null],
    ['date[]', 1182, '{2026-01-02,NULL}', [new Date(2026, 0, 2), null]],
    ['timestamp[]', 1115, '{"2026-01-02 03:04:05"}', [new Date(2026, 0, 2, 3, 4, 5)]],
    ['point', 600, '(1.5,-2)', { x: 1.5, y: -2 }],
    ['point[]', 1017, '{"(1,2)","(3,4)"}', [{ x: 1, y: 2 }, { x: 3, y: 4 }]], // prettier-ignore
    ['circle', 718, '<(1,2),3>', { x: 1, y: 2, radius: 3 }],
    ['boolean[]', 1000, '{t,f,NULL}', [true, false, null]],
    ['int4[]', 1007, '{1,-2,NULL}', [1, -2, null]],
    ['int4[] with bounds', 1007, '[0:1]={7,8}', [7, 8]],
    ['int4[] of two dimensions', 1007, '{{1,2},{3,4}}', [[1, 2], [3, 4]]], // prettier-ignore
    ['int8[], as text', 1016, '{9007199254740993}', ['9007199254740993']],
    ['numeric[], as numbers', 1231, '{1.50,NaN}', [1.5, NaN]],
    ['float8[]', 1022, '{1e300,-Infinity}', [1e300, -Infinity]],
    [
      'text[]',
      1009,
      '{a,"b,c","d\\"e\\\\",NULL,"NULL",""}',
      ['a', 'b,c', 'd"e\\', null, 'NULL', ''],
    ],
    ['an empty array', 1009, '{}', []],
    ['bytea[]', 1001, '{"\\\\x6869","\\\\x"}', [Buffer.from('hi'), Buffer.alloc(0)]],
    ['bytea[] escaped', 1001, '{"a\\\\000\\\\\\\\"}', [Buffer.from([97, 0, 92])]],
    ['jsonb[]', 3807, '{"{\\"a\\": 1}",NULL}', [{ a: 1 }, null]],
    ['uuid[]', 2951, '{a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11}', ['a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11']], // prettier-ignore
    ['int4range[], which pg leaves alone', 3905, '{"[1,2)"}', '{"[1,2)"}'],
  ];

  it.each(cases)('%s', (_name, type, text, value) => {
    expect(read(type, text)).toEqual(value);
  });

  it('has one reader for a type', () => {
    const types = Object.values(RESULT_TYPES).flatMap(({ from }) => from);
    expect(new Set(types).size).toBe(types.length);
    // Text in a result, or read by the driver as pg does: int8, numeric, int4, bool
    for (const type of [20, 1700, 23, 16, 17, 25, 114, 3802]) expect(types).not.toContain(type);
  });
});

describe('intervals read through the postgres driver', () => {
  it.each([
    [
      '1 year 2 mons -3 days 04:05:06.789',
      '6.789 seconds 5 minutes 4 hours -3 days 2 months 1 years',
    ],
    ['-04:05:06', '-6 seconds -5 minutes -4 hours'],
    ['00:05:00.5', '5 minutes 0.5 seconds'],
    ['00:00:00', '0'],
    ['1 day', '1 days'],
  ])('%s', (text, back) => {
    const interval = read(1186, text) as PostgresInterval;
    expect(interval).toBeInstanceOf(PostgresInterval);
    expect(interval.toPostgres()).toBe(back);
    expect(sent(interval)).toBe(back);
  });

  it('has the fields that are not zero, and the ISO form', () => {
    const interval = new PostgresInterval('1 year 3 days 04:00:06.5');
    expect({ ...interval }).toEqual({ years: 1, days: 3, hours: 4, seconds: 6, milliseconds: 500 });
    expect(interval.toISOString()).toBe('P1Y0M3DT4H0M6.5S');
    expect(interval.toISO()).toBe('P1Y0M3DT4H0M6.5S');
    expect(read(1187, '{"1 day",NULL}')).toEqual([new PostgresInterval('1 day'), null]);
  });
});
