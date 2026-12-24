// Values on their way through the `postgres` driver (postgres.js).
//
// The PostgreSQL adapter gives the same JavaScript values whichever driver it
// runs on, and takes the same ones as parameters. `pg` is the reference: where
// postgres.js reads or writes a type another way, this file says how it is
// done with `pg`. Its own readers stay in use where they agree (integers,
// floats, booleans, bytea, JSON, text).
import { types as nodeTypes } from 'util';

/**
 * PostgreSQL's type "unknown", which is what an untyped literal in the SQL has.
 * A parameter sent with it takes the type its place in the statement asks for,
 * as with `pg`, which names no type at all. postgres.js would ask the server for
 * the types of parameters without one before it sends them, a round trip more.
 */
const UNKNOWN = 705;
/** For a Buffer the server is asked, once for a prepared statement: see writeBytes(). */
const ASK = 0;

export interface Parameter {
  value: string | Buffer | null;
  type: number;
}

/**
 * A parameter as the driver is to send it: what `pg` makes of the value, as
 * text. `undefined` is NULL, a Date is its local time with the offset, an array
 * is a PostgreSQL array, and any other object is JSON (or what its toPostgres()
 * returns). A Buffer or typed array stays bytes.
 */
export function toParameter(value: unknown): Parameter {
  const written = write(value);
  if (!Buffer.isBuffer(written)) return { value: written, type: UNKNOWN };

  // The driver makes a string of a value whose type it does not know, and not every
  // byte survives that: better to say so than to store something else
  const bytes = Buffer.from(written.buffer, written.byteOffset, written.byteLength);
  bytes.toString = () => {
    throw new TypeError(
      'A Buffer was given for a parameter that is not bytea, text or JSON. Say in the SQL what it is, as in $1::bytea or $1::text'
    );
  };
  return { value: bytes, type: ASK };
}

/**
 * With `pg` a Buffer goes out as the bytes of whatever type its place in the
 * statement has: a bytea, but also the text of a text or JSON column. This driver
 * sends everything as text, and only knows how to write a bytea. Its writers, by
 * type OID, learn the others here.
 */
export function writeBytes(writers: Record<number, (value: unknown) => unknown>): void {
  const forBytes = (types: number[], write: (bytes: Buffer) => unknown): void => {
    for (const type of types) {
      const theirs = writers[type] as (value: unknown) => unknown;
      writers[type] = value => (Buffer.isBuffer(value) ? write(value) : theirs(value));
    }
  };
  // text, char(n), varchar, name, json, jsonb, xml: the server checks that it is UTF-8
  forBytes([25, 1042, 1043, 19, 114, 3802, 142], bytes => bytes);
  // boolean is one byte, uuid is 16
  forBytes([16], bytes => (bytes.length !== 1 ? String(bytes) : bytes[0] ? 't' : 'f'));
  forBytes([2950], bytes => Buffer.prototype.toString.call(bytes, 'hex'));
}

function write(value: unknown, seen?: unknown[]): string | Buffer | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'object') return String(value);
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (nodeTypes.isDate(value)) return writeDate(value);
  if (Array.isArray(value)) return writeArray(value);

  const { toPostgres } = value as {
    toPostgres?: (prepare: (inner: unknown) => unknown) => unknown;
  };
  if (typeof toPostgres === 'function') {
    if (seen?.includes(value)) {
      throw new Error(`circular reference detected while preparing "${value}" for query`);
    }
    return write(
      toPostgres.call(value, (inner: unknown) => write(inner)),
      [...(seen ?? []), value]
    );
  }
  // undefined for an object whose toJSON() returns it: NULL, like undefined
  return (JSON.stringify(value) as string | undefined) ?? null;
}

function writeArray(items: unknown[]): string {
  let text = '{';
  for (let i = 0; i < items.length; i++) {
    if (i > 0) text += ',';
    const item = items[i];
    const written = Array.isArray(item) ? null : write(item);
    if (Array.isArray(item)) text += writeArray(item);
    else if (written === null) text += 'NULL';
    else if (Buffer.isBuffer(written)) text += `\\\\x${written.toString('hex')}`;
    else text += `"${written.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return text + '}';
}

const pad = (value: number, length: number): string => String(value).padStart(length, '0');

/**
 * Local time with its offset. A timestamptz column stores the instant; a
 * timestamp or date column ignores the offset and stores the local time, which
 * reading gives back as the same Date.
 */
function writeDate(date: Date): string {
  const year = date.getFullYear();
  const offset = -date.getTimezoneOffset();
  const minutes = Math.abs(offset);
  return (
    // There is no year 0: 1 BC is 0 in JavaScript, 2 BC is -1
    `${pad(year < 1 ? 1 - year : year, 4)}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)}` +
    `T${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}` +
    `.${pad(date.getMilliseconds(), 3)}${offset < 0 ? '-' : '+'}` +
    `${pad(Math.floor(minutes / 60), 2)}:${pad(minutes % 60, 2)}${year < 1 ? ' BC' : ''}`
  );
}

const DATE =
  /^(\d+)-(\d\d)-(\d\d)(?: (\d\d):(\d\d):(\d\d)(?:\.(\d+))?(?:([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?)?)?( BC)?$/;

/**
 * A date, timestamp or timestamptz. Without an offset it is local time (a date
 * is local midnight); the infinities are numbers, and text in a DateStyle other
 * than ISO is null.
 */
export function readDate(text: string): Date | number | null {
  const match = DATE.exec(text);
  if (match === null) {
    return text === 'infinity' ? Infinity : text === '-infinity' ? -Infinity : null;
  }
  const year = match[12] === undefined ? Number(match[1]) : 1 - Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const hour = Number(match[4] ?? 0);
  const minute = Number(match[5] ?? 0);
  const second = Number(match[6] ?? 0);
  const ms = match[7] === undefined ? 0 : Number((match[7] + '00').slice(0, 3));
  // The Date constructor and Date.UTC() take the years 0 to 99 for 1900 to 1999
  const early = year >= 0 && year < 100;

  if (match[8] === undefined) {
    const local = new Date(year, month, day, hour, minute, second, ms);
    if (early) local.setFullYear(year);
    return local;
  }
  const offset = Number(match[9]) * 3600 + Number(match[10] ?? 0) * 60 + Number(match[11] ?? 0);
  const utc = new Date(Date.UTC(year, month, day, hour, minute, second, ms));
  if (early) utc.setUTCFullYear(year);
  return offset === 0
    ? utc
    : new Date(utc.getTime() - (match[8] === '-' ? -offset : offset) * 1000);
}

/** `{1,2,NULL}`, nested, quoted and with bounds (`[0:1]={1,2}`) alike. */
export function readArray(text: string, read: (item: string) => unknown): unknown[] {
  let at = text[0] === '[' ? text.indexOf('=') + 1 : 0;

  const level = (): unknown[] => {
    const items: unknown[] = [];
    at++; // the opening brace
    while (at < text.length && text[at] !== '}') {
      if (text[at] === '{') {
        items.push(level());
      } else if (text[at] === '"') {
        let item = '';
        for (at++; at < text.length && text[at] !== '"'; at++) {
          if (text[at] === '\\') at++;
          item += text[at];
        }
        at++;
        items.push(read(item));
      } else {
        const start = at;
        while (at < text.length && text[at] !== ',' && text[at] !== '}') at++;
        const item = text.slice(start, at);
        items.push(item === 'NULL' ? null : read(item));
      }
      if (text[at] === ',') at++;
    }
    at++; // the closing brace
    return items;
  };
  return level();
}

const INTERVAL_FIELDS = ['seconds', 'minutes', 'hours', 'days', 'months', 'years'] as const;

/**
 * An interval, with the fields and methods the `pg` driver's has. A field that
 * is zero is left out.
 */
export class PostgresInterval {
  // `declare`: a field that is not set is not there at all
  declare years?: number;
  declare months?: number;
  declare days?: number;
  declare hours?: number;
  declare minutes?: number;
  declare seconds?: number;
  declare milliseconds?: number;

  constructor(text: string) {
    const days = /([+-]?\d+)\s+(year|mon|day)/g;
    const names = { year: 'years', mon: 'months', day: 'days' } as const;
    for (let match = days.exec(text); match !== null; match = days.exec(text)) {
      this.set(names[match[2] as keyof typeof names], Number(match[1]));
    }
    const time = /([+-])?(\d+):(\d\d):(\d\d)(?:\.(\d{1,6}))?/.exec(text);
    if (time === null) return;
    const sign = time[1] === '-' ? -1 : 1;
    this.set('hours', sign * Number(time[2]));
    this.set('minutes', sign * Number(time[3]));
    this.set('seconds', sign * Number(time[4]));
    this.set('milliseconds', (sign * Number((time[5] ?? '').padEnd(6, '0'))) / 1000);
  }

  private set(field: (typeof INTERVAL_FIELDS)[number] | 'milliseconds', value: number): void {
    if (value !== 0) this[field] = value;
  }

  /** The seconds with their fraction, at most six digits of it. */
  private wholeSeconds(): string {
    const seconds = (this.seconds ?? 0) + (this.milliseconds ?? 0) / 1000;
    return this.milliseconds ? seconds.toFixed(6).replace(/\.?0+$/, '') : String(seconds);
  }

  /** Sent like this when the interval is a parameter. */
  toPostgres(): string {
    const fields = INTERVAL_FIELDS.filter(field => this[field] !== undefined);
    if (this.milliseconds && this.seconds === undefined) fields.push('seconds');
    if (fields.length === 0) return '0';
    return fields
      .map(field => `${field === 'seconds' ? this.wholeSeconds() : this[field]} ${field}`)
      .join(' ');
  }

  /** ISO 8601, such as P1Y0M3DT4H0M6.5S */
  toISOString(): string {
    return (
      `P${this.years ?? 0}Y${this.months ?? 0}M${this.days ?? 0}D` +
      `T${this.hours ?? 0}H${this.minutes ?? 0}M${this.wholeSeconds()}S`
    );
  }

  toISO(): string {
    return this.toISOString();
  }
}

function readPoint(text: string): { x: number; y: number } | null {
  const [, x, y] = /^\(([^,]+),([^)]+)\)$/.exec(text) ?? [];
  return x === undefined || y === undefined ? null : { x: parseFloat(x), y: parseFloat(y) };
}

function readCircle(text: string): { x: number; y: number; radius: number } | null {
  const [, at, radius] = /^<(\([^)]+\)),([^>]+)>$/.exec(text) ?? [];
  const centre = at === undefined ? null : readPoint(at);
  return centre === null || radius === undefined ? null : { ...centre, radius: parseFloat(radius) };
}

/** Both forms of `bytea_output`. */
function readBytea(text: string): Buffer {
  if (text.startsWith('\\x')) return Buffer.from(text.slice(2), 'hex');
  return Buffer.from(
    text.replace(/\\(?:\\|([0-3][0-7]{2}))/g, (_, octal: string | undefined) =>
      octal === undefined ? '\\' : String.fromCharCode(parseInt(octal, 8))
    ),
    'latin1'
  );
}

const same = (text: string): string => text;
const list =
  (read: (item: string) => unknown) =>
  (text: string): unknown[] =>
    readArray(text, read);
const integer = (text: string): number => parseInt(text, 10);

/**
 * The `types` option of postgres.js, by type OID (pg_type.oid, the same on every
 * server). Everything that is not here, int8 and numeric among them, is text.
 */
export const RESULT_TYPES: Record<string, { from: number[]; parse: (text: string) => unknown }> = {
  // date, timestamp, timestamptz
  moroDate: { from: [1082, 1114, 1184], parse: readDate },
  moroDates: { from: [1182, 1115, 1185], parse: list(readDate) },
  moroInterval: { from: [1186], parse: text => new PostgresInterval(text) },
  moroIntervals: { from: [1187], parse: list(text => new PostgresInterval(text)) },
  moroJsons: { from: [199, 3807], parse: list(text => JSON.parse(text)) },
  moroPoint: { from: [600], parse: readPoint },
  moroPoints: { from: [1017], parse: list(readPoint) },
  moroCircle: { from: [718], parse: readCircle },
  moroBooleans: { from: [1000], parse: list(text => text === 't') },
  // int2, int4, oid
  moroIntegers: { from: [1005, 1007, 1028], parse: list(integer) },
  // float4, float8, and numeric: a numeric alone is text, in an array a number
  moroFloats: { from: [1021, 1022, 1231], parse: list(parseFloat) },
  moroByteas: { from: [1001], parse: list(readBytea) },
  // text, varchar, bpchar, regproc, int8, uuid, inet, cidr, macaddr, money, time,
  // timetz, numrange
  moroTexts: {
    from: [1009, 1015, 1014, 1008, 1016, 2951, 1041, 651, 1040, 791, 1183, 1270, 3907],
    parse: list(same),
  },
  // Arrays of the other types come as the server writes them ('{a,b}')
  moroOtherArrays: {
    from: [
      143, 210, 270, 271, 272, 273, 629, 719, 775, 1002, 1003, 1006, 1010, 1011, 1012, 1013, 1018,
      1019, 1020, 1027, 1034, 1263, 1561, 1563, 2201, 2207, 2208, 2209, 2210, 2211, 2287, 2949,
      3221, 3643, 3644, 3645, 3735, 3770, 3905, 3909, 3911, 3913, 3927, 4073, 4090, 4097, 4192,
      5039, 6150, 6151, 6152, 6153, 6155, 6157,
    ],
    parse: same,
  },
};

/** The same readers by type number, for a single query. */
export const RESULT_PARSERS: Record<number, (text: string) => unknown> = Object.fromEntries(
  Object.values(RESULT_TYPES).flatMap(({ from, parse }) => from.map(type => [type, parse]))
);
